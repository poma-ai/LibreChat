process.env.RAG_API_URL = 'http://rag-api.local';
process.env.RAG_EMBED_QUEUE_SCOPE = 'global';
process.env.RAG_EMBED_RETRY_MAX_ATTEMPTS = '2';
process.env.RAG_EMBED_RETRY_BASE_DELAY_MS = '0';
process.env.RAG_EMBED_RETRY_MAX_DELAY_MS = '0';
process.env.RAG_EMBED_RETRY_JITTER_MS = '0';

jest.mock('fs', () => ({
  createReadStream: jest.fn(() => ({ mocked: 'stream' })),
}));

jest.mock('axios', () => ({
  post: jest.fn(),
  delete: jest.fn(),
}));

jest.mock('form-data', () =>
  jest.fn().mockImplementation(() => ({
    append: jest.fn(),
    getHeaders: jest.fn(() => ({ 'content-type': 'multipart/form-data' })),
  })),
);

jest.mock('@librechat/data-schemas', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock('librechat-data-provider', () => ({
  FileSources: {
    vectordb: 'vectordb',
  },
}));

jest.mock('@librechat/api', () => ({
  logAxiosError: jest.fn(),
  generateShortLivedToken: jest.fn(() => 'mock-token'),
}));

const axios = require('axios');
const { uploadVectors, __resetEmbedStateForTests } = require('../../../../../server/services/Files/VectorDB/crud');

function createReq(userId = 'user-1') {
  return {
    user: {
      id: userId,
    },
  };
}

function createFile(name = 'example.pdf') {
  return {
    path: `/tmp/${name}`,
    size: 123,
    originalname: name,
    mimetype: 'application/pdf',
  };
}

function createSuccessResponse() {
  return {
    status: 200,
    data: {
      status: true,
      known_type: true,
    },
  };
}

function createAxiosError({ status = 500, data = {}, message = 'request failed' } = {}) {
  const err = new Error(message);
  err.response = { status, data };
  return err;
}

describe('VectorDB embed retry behavior', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    __resetEmbedStateForTests();
  });

  it('retries once directly for non-retryable errors', async () => {
    axios.post
      .mockRejectedValueOnce(
        createAxiosError({
          status: 500,
          data: { code: 'SOME_ERROR', message: 'Unexpected server issue' },
        }),
      )
      .mockResolvedValueOnce(createSuccessResponse());

    const result = await uploadVectors({
      req: createReq(),
      file: createFile(),
      file_id: 'file-non-retryable-once',
    });

    expect(result).toMatchObject({
      filepath: 'vectordb',
      embedded: true,
    });
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  it('switches to serial queue for retryable TOO_MANY_JOBS responses', async () => {
    axios.post
      .mockRejectedValueOnce(
        createAxiosError({
          status: 403,
          data: {
            code: 'TOO_MANY_JOBS',
            message: 'Too many jobs',
            retryable: true,
            source: 'poma',
          },
        }),
      )
      .mockResolvedValueOnce(createSuccessResponse());

    const result = await uploadVectors({
      req: createReq(),
      file: createFile(),
      file_id: 'file-too-many-jobs',
    });

    expect(result).toMatchObject({
      filepath: 'vectordb',
      embedded: true,
    });
    expect(axios.post).toHaveBeenCalledTimes(2);
  });

  it('serializes queued retries to avoid retry bursts', async () => {
    let callNumber = 0;
    let queuedInFlight = 0;
    let maxQueuedInFlight = 0;

    axios.post.mockImplementation(() => {
      callNumber += 1;
      if (callNumber <= 2) {
        return new Promise((_, reject) => {
          setTimeout(
            () =>
              reject(
                createAxiosError({
                  status: 403,
                  data: {
                    code: 'TOO_MANY_JOBS',
                    message: 'Too many jobs',
                    retryable: true,
                    source: 'poma',
                  },
                }),
              ),
            0,
          );
        });
      }

      queuedInFlight += 1;
      maxQueuedInFlight = Math.max(maxQueuedInFlight, queuedInFlight);
      return new Promise((resolve) => {
        setTimeout(() => {
          queuedInFlight -= 1;
          resolve(createSuccessResponse());
        }, 20);
      });
    });

    const [resultA, resultB] = await Promise.all([
      uploadVectors({
        req: createReq('user-a'),
        file: createFile('a.pdf'),
        file_id: 'file-a',
      }),
      uploadVectors({
        req: createReq('user-b'),
        file: createFile('b.pdf'),
        file_id: 'file-b',
      }),
    ]);

    expect(resultA.embedded).toBe(true);
    expect(resultB.embedded).toBe(true);
    expect(callNumber).toBe(4);
    expect(maxQueuedInFlight).toBe(1);
  });

  it('propagates structured upstream error fields on final failure', async () => {
    axios.post.mockRejectedValue(
      createAxiosError({
        status: 503,
        data: {
          code: 'VECTOR_DB_TRANSIENT_ERROR',
          detail: 'SSL SYSCALL error: EOF detected',
          retryable: true,
          source: 'vector_db',
          upstream_status: 500,
          upstream_detail: 'DB connection dropped',
        },
      }),
    );

    await expect(
      uploadVectors({
        req: createReq(),
        file: createFile(),
        file_id: 'file-final-failure',
      }),
    ).rejects.toMatchObject({
      name: 'VectorUploadError',
      code: 'VECTOR_DB_TRANSIENT_ERROR',
      retryable: true,
      source: 'vector_db',
      upstream_status: 500,
      upstream_detail: 'DB connection dropped',
    });
  });
});
