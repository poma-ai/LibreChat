const axios = require('axios');
const { tool } = require('@langchain/core/tools');
const { logger } = require('@librechat/data-schemas');
const { generateShortLivedToken } = require('@librechat/api');
const { Tools, EToolResources } = require('librechat-data-provider');
const { filterFilesByAgentAccess } = require('~/server/services/Files/permissions');
const { getFiles } = require('~/models');

const DEFAULT_TOP_K = 5;
const MAX_RESULTS = 10;

const fileSearchJsonSchema = {
  type: 'object',
  properties: {
    query: {
      type: 'string',
      description:
        "A natural language query to search for relevant information in the files. Be specific and use keywords related to the information you're looking for. The query will be used for semantic similarity matching against the file contents.",
    },
  },
  required: ['query'],
};

/**
 * @typedef {Object} RagOptions
 * @property {boolean} enabled
 * @property {number} k
 * @property {string} filter
 */

/**
 * @param {unknown} rag
 * @returns {RagOptions}
 */
const sanitizeRagOptions = (rag) => {
  const enabled = rag?.enabled === true || rag?.enabled === 'true';

  const parsedK = Number.parseInt(String(rag?.k ?? ''), 10);
  const k = Number.isFinite(parsedK) && parsedK > 0 ? parsedK : DEFAULT_TOP_K;

  const filter = typeof rag?.filter === 'string' ? rag.filter.trim() : '';

  return {
    enabled,
    k,
    filter,
  };
};

/**
 * @param {unknown} value
 * @returns {Array<{ docInfo: any; distance: number }>}
 */
const normalizeRagResponse = (value) => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry) => {
      if (!Array.isArray(entry) || entry.length < 2) {
        return null;
      }

      const [docInfo, rawDistance] = entry;
      const distance =
        typeof rawDistance === 'number' ? rawDistance : Number.parseFloat(String(rawDistance));
      if (!Number.isFinite(distance) || docInfo == null || typeof docInfo !== 'object') {
        return null;
      }

      return { docInfo, distance };
    })
    .filter((entry) => entry != null);
};

/**
 * @param {object} params
 * @param {Array<{ response: { data: unknown }; file_id?: string }>} params.responses
 * @param {boolean} params.fileCitations
 * @returns {[string, { [x: string]: { sources: any[]; fileCitations: boolean } }]}
 */
const formatResults = ({ responses, fileCitations }) => {
  const formattedResults = responses
    .flatMap(({ response, file_id }) =>
      normalizeRagResponse(response?.data).map(({ docInfo, distance }) => {
        const metadata = docInfo?.metadata ?? {};
        const sourcePath = typeof metadata?.source === 'string' ? metadata.source : '';
        const filenameFromSource = sourcePath.split('/').pop();
        const filename = filenameFromSource || file_id || 'Unknown file';
        const page =
          typeof metadata.page === 'number' || typeof metadata.page === 'string'
            ? metadata.page
            : null;
        const content = typeof docInfo?.page_content === 'string' ? docInfo.page_content : '';
        const responseFileId =
          metadata.file_id ?? metadata.fileId ?? metadata.fileID ?? file_id ?? undefined;

        return {
          filename,
          content,
          distance,
          file_id: responseFileId,
          page,
        };
      }),
    )
    .sort((a, b) => a.distance - b.distance)
    .slice(0, MAX_RESULTS);

  if (formattedResults.length === 0) {
    return [
      'No content found in the files. The files may not have been processed correctly or you may need to refine your query.',
      undefined,
    ];
  }

  const formattedString = formattedResults
    .map(
      (result, index) =>
        `File: ${result.filename}${
          fileCitations ? `\nAnchor: \\ue202turn0file${index} (${result.filename})` : ''
        }\nRelevance: ${(1.0 - result.distance).toFixed(4)}\nContent: ${result.content}\n`,
    )
    .join('\n---\n');

  const sources = formattedResults.map((result) => ({
    type: 'file',
    fileId: result.file_id,
    content: result.content,
    fileName: result.filename,
    relevance: 1.0 - result.distance,
    pages: result.page ? [result.page] : [],
    pageRelevance: result.page ? { [result.page]: 1.0 - result.distance } : {},
  }));

  return [formattedString, { [Tools.file_search]: { sources, fileCitations } }];
};

/**
 *
 * @param {Object} options
 * @param {ServerRequest} options.req
 * @param {Agent['tool_resources']} options.tool_resources
 * @param {string} [options.agentId] - The agent ID for file access control
 * @param {Array<string>} [options.requestFileIds] - Files explicitly attached on this prompt
 * @param {unknown} [options.rag]
 * @returns {Promise<{
 *   files: Array<{ file_id: string; filename: string; explicitAttachment: boolean }>,
 *   toolContext: string
 * }>}
 */
const primeFiles = async (options) => {
  const { tool_resources, req, agentId } = options;
  const requestFileSet = new Set(options.requestFileIds ?? []);
  const ragOptions = sanitizeRagOptions(options.rag);
  const file_ids = tool_resources?.[EToolResources.file_search]?.file_ids ?? [];
  const resourceFiles = tool_resources?.[EToolResources.file_search]?.files ?? [];

  // Get all files first
  const allFiles = (await getFiles({ file_id: { $in: file_ids } }, null, { text: 0 })) ?? [];

  // Filter by access if user and agent are provided
  let dbFiles;
  if (req?.user?.id && agentId) {
    dbFiles = await filterFilesByAgentAccess({
      files: allFiles,
      userId: req.user.id,
      role: req.user.role,
      agentId,
    });
  } else {
    dbFiles = allFiles;
  }

  dbFiles = dbFiles.concat(resourceFiles);

  let toolContext = ragOptions.enabled
    ? `- Note: Semantic search is available through the ${Tools.file_search} tool across the user's global RAG library. Use it when the user asks questions about their uploaded documents.`
    : `- Note: Semantic search is available through the ${Tools.file_search} tool but no files are currently loaded. Request the user to upload documents to search through.`;

  const files = [];
  for (let i = 0; i < dbFiles.length; i++) {
    const file = dbFiles[i];
    if (!file || !file.file_id) {
      continue;
    }
    if (files.length === 0) {
      toolContext = `- Note: Use the ${Tools.file_search} tool to find relevant information within:`;
    }
    const explicitAttachment = requestFileSet.has(file.file_id);
    toolContext += `\n\t- ${file.filename}${explicitAttachment ? ' (just attached by user)' : ''}`;
    files.push({
      file_id: file.file_id,
      filename: file.filename,
      explicitAttachment,
    });
  }

  return { files, toolContext };
};

/**
 *
 * @param {Object} options
 * @param {string} options.userId
 * @param {Array<{ file_id: string; filename: string; explicitAttachment?: boolean }>} options.files
 * @param {string} [options.entity_id]
 * @param {unknown} [options.rag]
 * @param {boolean} [options.fileCitations=false] - Whether to include citation instructions
 * @returns
 */
const createFileSearchTool = async ({
  userId,
  files,
  entity_id,
  rag,
  fileCitations = false,
}) => {
  return tool(
    async ({ query }) => {
      const ragOptions = sanitizeRagOptions(rag);
      const hasExplicitAttachments = files.some((file) => file.explicitAttachment === true);
      const useGlobalRag = ragOptions.enabled === true && hasExplicitAttachments === false;
      logger.debug(
        `[${Tools.file_search}] Routing decision: rag.enabled=${ragOptions.enabled}, explicitAttachments=${hasExplicitAttachments}, files=${files.length}, useGlobalRag=${useGlobalRag}`,
      );

      if (files.length === 0 && useGlobalRag === false) {
        return ['No files to search. Instruct the user to add files for the search.', undefined];
      }

      const jwtToken = generateShortLivedToken(userId);
      if (!jwtToken) {
        return ['There was an error authenticating the file search request.', undefined];
      }

      /**
       * @param {import('librechat-data-provider').TFile} file
       * @returns {{ file_id: string, query: string, k: number, entity_id?: string }}
       */
      const createQueryBody = (file) => {
        const body = {
          file_id: file.file_id,
          query,
          k: DEFAULT_TOP_K,
        };
        if (!entity_id) {
          return body;
        }
        body.entity_id = entity_id;
        logger.debug(`[${Tools.file_search}] RAG API /query body`, body);
        return body;
      };

      if (useGlobalRag) {
        /** @type {{ query: string; entity_id: string; k: number; filter?: string }} */
        const body = {
          query,
          entity_id: userId,
          k: ragOptions.k,
        };

        if (ragOptions.filter) {
          body.filter = ragOptions.filter;
        }

        logger.debug(`[${Tools.file_search}] RAG API /query_global body`, body);

        const globalResult = await axios
          .post(`${process.env.RAG_API_URL}/query_global`, body, {
            headers: {
              Authorization: `Bearer ${jwtToken}`,
              'Content-Type': 'application/json',
            },
          })
          .catch((error) => {
            logger.error('Error encountered in `file_search` while querying global RAG:', error);
            return null;
          });

        if (!globalResult) {
          return ['No results found or errors occurred while searching the files.', undefined];
        }

        return formatResults({
          responses: [{ response: globalResult }],
          fileCitations,
        });
      }

      const queryPromises = files.map((file) =>
        axios
          .post(`${process.env.RAG_API_URL}/query`, createQueryBody(file), {
            headers: {
              Authorization: `Bearer ${jwtToken}`,
              'Content-Type': 'application/json',
            },
          })
          .then((response) => ({ response, file_id: file.file_id }))
          .catch((error) => {
            logger.error('Error encountered in `file_search` while querying file:', error);
            return null;
          }),
      );

      const results = await Promise.all(queryPromises);
      const validResults = results.filter((result) => result !== null);
      if (validResults.length === 0) {
        return ['No results found or errors occurred while searching the files.', undefined];
      }

      return formatResults({
        responses: validResults,
        fileCitations,
      });
    },
    {
      name: Tools.file_search,
      responseFormat: 'content_and_artifact',
      description: `Performs semantic search across attached "${Tools.file_search}" documents using natural language queries. This tool analyzes the content of uploaded files to find relevant information, quotes, and passages that best match your query. Use this to extract specific information or find relevant sections within the available documents.${
        fileCitations
          ? `

**CITE FILE SEARCH RESULTS:**
Use the EXACT anchor markers shown below (copy them verbatim) immediately after statements derived from file content. Reference the filename in your text:
- File citation: "The document.pdf states that... \\ue202turn0file0"  
- Page reference: "According to report.docx... \\ue202turn0file1"
- Multi-file: "Multiple sources confirm... \\ue200\\ue202turn0file0\\ue202turn0file1\\ue201"

**CRITICAL:** Output these escape sequences EXACTLY as shown (e.g., \\ue202turn0file0). Do NOT substitute with other characters like † or similar symbols.
**ALWAYS mention the filename in your text before the citation marker. NEVER use markdown links or footnotes.**`
          : ''
      }`,
      schema: fileSearchJsonSchema,
    },
  );
};

module.exports = {
  createFileSearchTool,
  primeFiles,
  fileSearchJsonSchema,
  sanitizeRagOptions,
  formatResults,
};
