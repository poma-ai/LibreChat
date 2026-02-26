const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
const { logger } = require('@librechat/data-schemas');
const { FileSources } = require('librechat-data-provider');
const { logAxiosError, generateShortLivedToken } = require('@librechat/api');

/** @type {Map<string, Promise<unknown>>} */
const userEmbedQueue = new Map();
/** @type {Set<string>} */
const serialEmbedUsers = new Set();

function safeInt(value) {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function getErrorBodyMessage(error) {
  const data = error?.response?.data;
  if (!data) {
    return '';
  }

  if (typeof data === 'string') {
    return data;
  }

  const candidates = [data.detail, data.message, data.error];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate) {
      return candidate;
    }
  }

  if (Array.isArray(data.errors) && data.errors.length > 0) {
    return data.errors.map((entry) => String(entry)).join('; ');
  }

  return '';
}

function isTooManyJobsError(error) {
  const status = safeInt(error?.response?.status);
  const data = error?.response?.data;
  const code = typeof data?.code === 'string' ? data.code : '';
  const source = typeof data?.source === 'string' ? data.source.toLowerCase() : '';
  const retryable = data?.retryable === true;
  const message = `${getErrorBodyMessage(error)} ${error?.message ?? ''}`.toLowerCase();

  if (retryable && source === 'poma') {
    return true;
  }

  return (
    (status === 400 || status === 403 || status == null) &&
    (code === 'TOO_MANY_JOBS' || message.includes('too many jobs'))
  );
}

async function enqueueUserEmbed(userId, task) {
  const prev = userEmbedQueue.get(userId) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (userEmbedQueue.get(userId) === run) {
        userEmbedQueue.delete(userId);
      }
    });

  userEmbedQueue.set(userId, run);
  return run;
}

async function postEmbedRequest({ req, file, file_id, entity_id, storageMetadata }) {
  logger.info('[POMA/RAG] postEmbedRequest sending /embed', {
    file_id,
    entity_id: entity_id ?? null,
  });
  const jwtToken = generateShortLivedToken(req.user.id);
  const formData = new FormData();
  formData.append('file_id', file_id);
  formData.append('file', fs.createReadStream(file.path));
  if (entity_id != null && entity_id) {
    formData.append('entity_id', entity_id);
  }

  if (storageMetadata) {
    formData.append('storage_metadata', JSON.stringify(storageMetadata));
  }

  const formHeaders = formData.getHeaders();

  return axios.post(`${process.env.RAG_API_URL}/embed`, formData, {
    headers: {
      Authorization: `Bearer ${jwtToken}`,
      accept: 'application/json',
      ...formHeaders,
    },
  });
}

/**
 * Deletes a file from the vector database. This function takes a file object, constructs the full path, and
 * verifies the path's validity before deleting the file. If the path is invalid, an error is thrown.
 *
 * @param {ServerRequest} req - The request object from Express.
 * @param {MongoFile} file - The file object to be deleted. It should have a `filepath` property that is
 *                           a string representing the path of the file relative to the publicPath.
 *
 * @returns {Promise<void>}
 *          A promise that resolves when the file has been successfully deleted, or throws an error if the
 *          file path is invalid or if there is an error in deletion.
 */
const deleteVectors = async (req, file) => {
  if (!file.embedded || !process.env.RAG_API_URL) {
    return;
  }
  try {
    const jwtToken = generateShortLivedToken(req.user.id);

    return await axios.delete(`${process.env.RAG_API_URL}/documents`, {
      headers: {
        Authorization: `Bearer ${jwtToken}`,
        'Content-Type': 'application/json',
        accept: 'application/json',
      },
      data: [file.file_id],
    });
  } catch (error) {
    logAxiosError({
      error,
      message: 'Error deleting vectors',
    });
    if (
      error.response &&
      error.response.status !== 404 &&
      (error.response.status < 200 || error.response.status >= 300)
    ) {
      logger.warn('Error deleting vectors, file will not be deleted');
      throw new Error(error.message || 'An error occurred during file deletion.');
    }
  }
};

/**
 * Uploads a file to the configured Vector database
 *
 * @param {Object} params - The params object.
 * @param {Object} params.req - The request object from Express. It should have a `user` property with an `id` representing the user
 * @param {Express.Multer.File} params.file - The file object, which is part of the request. The file object should
 *                                     have a `path` property that points to the location of the uploaded file.
 * @param {string} params.file_id - The file ID.
 * @param {string} [params.entity_id] - The entity ID for shared resources.
 * @param {Object} [params.storageMetadata] - Storage metadata for dual storage pattern.
 *
 * @returns {Promise<{ filepath: string, bytes: number }>}
 *          A promise that resolves to an object containing:
 *            - filepath: The path where the file is saved.
 *            - bytes: The size of the file in bytes.
 */
async function uploadVectors({ req, file, file_id, entity_id, storageMetadata }) {
  if (!process.env.RAG_API_URL) {
    throw new Error('RAG_API_URL not defined');
  }

  logger.info('[POMA/RAG] uploadVectors called', {
    file_id,
    userId: req.user?.id,
  });

  try {
    const userId = req.user.id;
    const runEmbed = async () =>
      postEmbedRequest({
        req,
        file,
        file_id,
        entity_id,
        storageMetadata,
      });

    let response;
    if (serialEmbedUsers.has(userId)) {
      logger.info('[POMA/RAG] embed using serial queue (no prior failure)', { userId, file_id });
      response = await enqueueUserEmbed(userId, runEmbed);
    } else {
      try {
        logger.info('[POMA/RAG] embed first attempt', { file_id });
        response = await runEmbed();
        logger.info('[POMA/RAG] embed first attempt succeeded', { file_id });
      } catch (error) {
        if (!isTooManyJobsError(error)) {
          throw error;
        }

        serialEmbedUsers.add(userId);
        logger.warn('[POMA/RAG] embed rate-limited, retrying via queue (second /embed)', {
          userId,
          file_id,
          status: error?.response?.status,
          body: error?.response?.data,
        });

        response = await enqueueUserEmbed(userId, runEmbed);
      }
    }

    const responseData = response.data;
    logger.debug('Response from embedding file', responseData);

    if (responseData.known_type === false) {
      throw new Error(`File embedding failed. The filetype ${file.mimetype} is not supported`);
    }

    if (!responseData.status) {
      throw new Error('File embedding failed.');
    }

    return {
      bytes: file.size,
      filename: file.originalname,
      filepath: FileSources.vectordb,
      embedded: Boolean(responseData.known_type),
    };
  } catch (error) {
    logAxiosError({
      error,
      message: 'Error uploading vectors',
    });
    throw new Error(error.message || 'An error occurred during file upload.');
  }
}

module.exports = {
  deleteVectors,
  uploadVectors,
};
