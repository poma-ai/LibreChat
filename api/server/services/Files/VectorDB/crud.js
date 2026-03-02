const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
const { logger } = require('@librechat/data-schemas');
const { FileSources } = require('librechat-data-provider');
const { logAxiosError, generateShortLivedToken } = require('@librechat/api');

/** @type {Map<string, Promise<unknown>>} */
const embedQueueByKey = new Map();
/** @type {Set<string>} */
const serialEmbedKeys = new Set();

const GLOBAL_EMBED_QUEUE_KEY = 'poma:global';
const EMBED_QUEUE_SCOPE = (process.env.RAG_EMBED_QUEUE_SCOPE ?? 'global').toLowerCase();
const EMBED_RETRY_MAX_ATTEMPTS = Math.max(
  1,
  safeInt(process.env.RAG_EMBED_RETRY_MAX_ATTEMPTS) ?? 6,
);
const EMBED_RETRY_BASE_DELAY_MS = Math.max(
  0,
  safeInt(process.env.RAG_EMBED_RETRY_BASE_DELAY_MS) ?? 1000,
);
const EMBED_RETRY_MAX_DELAY_MS = Math.max(
  EMBED_RETRY_BASE_DELAY_MS,
  safeInt(process.env.RAG_EMBED_RETRY_MAX_DELAY_MS) ?? 15000,
);
const EMBED_RETRY_JITTER_MS = Math.max(0, safeInt(process.env.RAG_EMBED_RETRY_JITTER_MS) ?? 250);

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getEmbedQueueKey(userId) {
  if (EMBED_QUEUE_SCOPE === 'user') {
    return `user:${userId}`;
  }
  return GLOBAL_EMBED_QUEUE_KEY;
}

function classifyEmbedError(error) {
  const status = safeInt(error?.response?.status);
  const data = error?.response?.data;
  const code = typeof data?.code === 'string' ? data.code : '';
  const source = typeof data?.source === 'string' ? data.source.toLowerCase() : '';
  const retryable = data?.retryable === true;
  const message = `${getErrorBodyMessage(error)} ${error?.message ?? ''}`.toLowerCase();

  const structuredRetryable = retryable && (source === 'poma' || source === 'vector_db');
  const knownRetryableCode =
    code === 'TOO_MANY_JOBS' ||
    code === 'POMA_RETRYABLE_UPSTREAM_ERROR' ||
    code === 'VECTOR_DB_TRANSIENT_ERROR';
  const retryableCode = knownRetryableCode && (!source || source === 'poma' || source === 'vector_db');
  const legacyTooManyJobs =
    (status === 400 || status === 403 || status === 429 || status === 503 || status == null) &&
    (code === 'TOO_MANY_JOBS' || message.includes('too many jobs'));

  return {
    status,
    data,
    code,
    source,
    message,
    retryable: structuredRetryable || retryableCode || legacyTooManyJobs,
  };
}

function isRetryableEmbedError(error) {
  return classifyEmbedError(error).retryable;
}

function computeRetryDelayMs(failedAttemptCount) {
  const exponentialDelay = EMBED_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, failedAttemptCount - 1);
  const cappedDelay = Math.min(exponentialDelay, EMBED_RETRY_MAX_DELAY_MS);
  if (EMBED_RETRY_JITTER_MS <= 0) {
    return cappedDelay;
  }
  const jitter = Math.floor(Math.random() * (EMBED_RETRY_JITTER_MS + 1));
  return cappedDelay + jitter;
}

function toEmbedResponseError(responseData, statusCode = 500) {
  const detail =
    (typeof responseData?.detail === 'string' && responseData.detail) ||
    (typeof responseData?.message === 'string' && responseData.message) ||
    (typeof responseData?.error === 'string' && responseData.error) ||
    'File embedding failed.';
  const error = new Error(detail);
  error.name = 'EmbedResponseError';
  error.response = {
    status: statusCode,
    data: responseData,
  };
  return error;
}

function buildUploadError(error, { file_id }) {
  if (error?.name === 'VectorUploadError') {
    return error;
  }

  const classification = classifyEmbedError(error);
  const detail = getErrorBodyMessage(error) || error?.message || 'An error occurred during file upload.';
  const messagePrefix = classification.code
    ? `Error uploading vectors [${classification.code}]`
    : 'Error uploading vectors';
  const wrappedError = new Error(`${messagePrefix}: ${detail}`);
  wrappedError.name = 'VectorUploadError';
  wrappedError.file_id = file_id;
  wrappedError.retryable = classification.retryable;
  wrappedError.code = classification.code || undefined;
  wrappedError.source = classification.source || undefined;
  wrappedError.status = classification.status;
  wrappedError.detail = detail;
  wrappedError.cause = error;

  if (classification.data && typeof classification.data === 'object') {
    wrappedError.responseData = classification.data;
    if (classification.data.upstream_status != null) {
      wrappedError.upstream_status = classification.data.upstream_status;
    }
    if (classification.data.upstream_code != null) {
      wrappedError.upstream_code = classification.data.upstream_code;
    }
    if (classification.data.upstream_detail != null) {
      wrappedError.upstream_detail = classification.data.upstream_detail;
    }
    if (classification.data.attempts != null) {
      wrappedError.attempts = classification.data.attempts;
    }
  }

  return wrappedError;
}

async function enqueueEmbedByKey(queueKey, task) {
  const prev = embedQueueByKey.get(queueKey) ?? Promise.resolve();
  const run = prev
    .catch(() => undefined)
    .then(task)
    .finally(() => {
      if (embedQueueByKey.get(queueKey) === run) {
        embedQueueByKey.delete(queueKey);
      }
    });

  embedQueueByKey.set(queueKey, run);
  return run;
}

async function runQueuedEmbedWithRetries({ runEmbed, queueKey, file_id, initialError }) {
  let retryableFailureCount = 0;
  let retriedNonRetryableOnce = false;
  let currentError = initialError;

  while (true) {
    if (currentError) {
      const classification = classifyEmbedError(currentError);

      if (classification.retryable) {
        retryableFailureCount += 1;
        if (retryableFailureCount >= EMBED_RETRY_MAX_ATTEMPTS) {
          logger.error('[POMA/RAG] queued embed retry attempts exhausted', {
            queueKey,
            file_id,
            retryableFailureCount,
            maxAttempts: EMBED_RETRY_MAX_ATTEMPTS,
            status: classification.status,
            code: classification.code,
            source: classification.source,
            body: classification.data,
          });
          throw currentError;
        }

        const delayMs = computeRetryDelayMs(retryableFailureCount);
        logger.warn('[POMA/RAG] queued embed retryable failure, backing off before retry', {
          queueKey,
          file_id,
          failedAttempts: retryableFailureCount,
          maxAttempts: EMBED_RETRY_MAX_ATTEMPTS,
          delayMs,
          status: classification.status,
          code: classification.code,
          source: classification.source,
        });
        await sleep(delayMs);
      } else if (!retriedNonRetryableOnce) {
        retriedNonRetryableOnce = true;
        logger.warn('[POMA/RAG] queued embed non-retryable failure, retrying once immediately', {
          queueKey,
          file_id,
          status: classification.status,
          code: classification.code,
          source: classification.source,
          body: classification.data,
        });
      } else {
        throw currentError;
      }
    }

    try {
      return await runEmbed();
    } catch (error) {
      currentError = error;
    }
  }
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
    const queueKey = getEmbedQueueKey(userId);
    const runEmbed = async () =>
      postEmbedRequest({
        req,
        file,
        file_id,
        entity_id,
        storageMetadata,
      });

    let response;
    if (serialEmbedKeys.has(queueKey)) {
      logger.info('[POMA/RAG] embed using active serial queue', { userId, queueKey, file_id });
      response = await enqueueEmbedByKey(queueKey, () =>
        runQueuedEmbedWithRetries({
          runEmbed,
          queueKey,
          file_id,
        }),
      );
    } else {
      try {
        logger.info('[POMA/RAG] embed first attempt', { file_id });
        response = await runEmbed();
        logger.info('[POMA/RAG] embed first attempt succeeded', { file_id });
      } catch (firstError) {
        if (!isRetryableEmbedError(firstError)) {
          logger.warn('[POMA/RAG] embed first attempt failed (non-retryable), retrying once', {
            userId,
            queueKey,
            file_id,
            status: firstError?.response?.status,
            body: firstError?.response?.data,
          });

          try {
            response = await runEmbed();
          } catch (secondError) {
            if (!isRetryableEmbedError(secondError)) {
              throw secondError;
            }

            serialEmbedKeys.add(queueKey);
            logger.warn('[POMA/RAG] embed switched to serial queue after second direct failure', {
              userId,
              queueKey,
              file_id,
              status: secondError?.response?.status,
              body: secondError?.response?.data,
            });
            response = await enqueueEmbedByKey(queueKey, () =>
              runQueuedEmbedWithRetries({
                runEmbed,
                queueKey,
                file_id,
                initialError: secondError,
              }),
            );
          }
        } else {
          serialEmbedKeys.add(queueKey);
          logger.warn('[POMA/RAG] embed switched to serial queue due to retryable upstream limit', {
            userId,
            queueKey,
            file_id,
            status: firstError?.response?.status,
            body: firstError?.response?.data,
          });

          response = await enqueueEmbedByKey(queueKey, () =>
            runQueuedEmbedWithRetries({
              runEmbed,
              queueKey,
              file_id,
              initialError: firstError,
            }),
          );
        }
      }
    }

    const responseData = response?.data ?? {};
    logger.debug('Response from embedding file', responseData);

    if (responseData.known_type === false) {
      throw toEmbedResponseError({
        code: 'UNSUPPORTED_FILE_TYPE',
        detail: `File embedding failed. The filetype ${file.mimetype} is not supported`,
        message: `File embedding failed. The filetype ${file.mimetype} is not supported`,
        retryable: false,
      });
    }

    if (!responseData.status) {
      throw toEmbedResponseError(responseData, safeInt(response?.status) ?? 500);
    }

    return {
      bytes: file.size,
      filename: file.originalname,
      filepath: FileSources.vectordb,
      embedded: Boolean(responseData.known_type),
    };
  } catch (error) {
    const uploadError = buildUploadError(error, { file_id });
    logAxiosError({
      error,
      message: 'Error uploading vectors',
    });
    throw uploadError;
  }
}

function __resetEmbedStateForTests() {
  embedQueueByKey.clear();
  serialEmbedKeys.clear();
}

module.exports = {
  deleteVectors,
  uploadVectors,
  __resetEmbedStateForTests,
};
