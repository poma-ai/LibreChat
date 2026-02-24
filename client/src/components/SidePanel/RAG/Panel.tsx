import { useCallback, useRef, useState } from 'react';
import { AttachmentIcon } from '@librechat/client';
import { EToolResources } from 'librechat-data-provider';
import { useRecoilState, useSetRecoilState } from 'recoil';
import type { ExtendedFile, RagUploadVisualStatus } from '~/common';
import FileRow from '~/components/Chat/Input/Files/FileRow';
import { useFileHandling, useLocalize } from '~/hooks';
import store from '~/store';

const DEFAULT_TOP_K = 5;
const MIN_TOP_K = 1;
const RAG_PROGRESS_COOLDOWN_MS = 10_000;

const sanitizeTopK = (value: number) => {
  if (!Number.isFinite(value)) {
    return DEFAULT_TOP_K;
  }
  return Math.max(MIN_TOP_K, Math.trunc(value));
};

export default function RAGPanel() {
  const localize = useLocalize();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dropInProgressRef = useRef(false);
  const [, setRagFilesLoading] = useState(false);
  const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [ragTopK, setRagTopK] = useRecoilState(store.ragTopK);
  const [ragFilter, setRagFilter] = useRecoilState(store.ragFilter);
  const setRagUploadProgress = useSetRecoilState(store.ragUploadProgress);

  const handleRagUploadStateChange = useCallback(
    (fileId: string, state: RagUploadVisualStatus) => {
      setRagUploadProgress((prev) => {
        const inIdleLikeState = prev.state === 'idle' || prev.state === 'cooldown';

        if (inIdleLikeState && state !== 'not_started') {
          return prev;
        }

        const base =
          inIdleLikeState && state === 'not_started'
            ? {
                batchId: prev.batchId + 1,
                state: 'running' as const,
                files: {} as Record<string, RagUploadVisualStatus>,
                cooldownUntil: undefined,
              }
            : {
                ...prev,
                state: 'running' as const,
                cooldownUntil: undefined,
              };

        if (base.files[fileId] === state) {
          return base;
        }

        const nextFiles = {
          ...base.files,
          [fileId]: state,
        };
        const statuses = Object.values(nextFiles);

        if (statuses.length === 0) {
          return base;
        }

        const allTerminal = statuses.every((status) => status === 'finished' || status === 'failed');
        const allFinished = statuses.every((status) => status === 'finished');

        if (allFinished) {
          return {
            ...base,
            files: nextFiles,
            state: 'cooldown',
            cooldownUntil: Date.now() + RAG_PROGRESS_COOLDOWN_MS,
          };
        }

        if (allTerminal) {
          return {
            batchId: base.batchId,
            state: 'idle',
            files: {},
            cooldownUntil: undefined,
          };
        }

        return {
          ...base,
          files: nextFiles,
        };
      });
    },
    [setRagUploadProgress],
  );

  const { handleFiles, handleFileChange } = useFileHandling({
    fileSetter: setFiles,
    setFilesLoading: setRagFilesLoading,
    additionalMetadata: { rag_global: 'true' },
    onUploadStateChange: handleRagUploadStateChange,
  });

  const handleSelectFiles = () => {
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
    fileInputRef.current?.click();
  };

  const uploadDroppedFiles = async (droppedFiles: FileList) => {
    if (!droppedFiles || droppedFiles.length === 0) {
      return;
    }
    dropInProgressRef.current = true;
    setRagFilesLoading(true);
    try {
      await handleFiles(droppedFiles, EToolResources.file_search);
    } finally {
      // Ignore any input onChange fired by the same drop (some browsers populate the input too)
      setTimeout(() => {
        dropInProgressRef.current = false;
      }, 500);
    }
  };

  const onFileInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>, toolResource: string) => {
      const fileCount = event.target.files?.length ?? 0;
      if (dropInProgressRef.current) {
        console.log('[POMA/RAG] file input onChange fired but ignored (drop in progress)', {
          fileCount,
        });
        event.target.value = '';
        return;
      }
      console.log('[POMA/RAG] file input onChange fired, handling', { fileCount, toolResource });
      handleFileChange(event, toolResource);
    },
    [handleFileChange],
  );

  return (
    <div className="w-full space-y-3">
      {/* File input lives outside the drop zone so a single drop only triggers onDrop, not also input's onChange */}
      <input
        multiple={true}
        type="file"
        style={{ display: 'none' }}
        tabIndex={-1}
        ref={fileInputRef}
        onChange={(event) => onFileInputChange(event, EToolResources.file_search)}
      />
      <div
        className={`rounded-lg border-2 border-dashed p-3 transition-colors ${
          isDraggingOver
            ? 'border-border-heavy bg-surface-secondary'
            : 'border-border-light bg-transparent'
        }`}
        onDragEnter={(event) => {
          event.preventDefault();
          setIsDraggingOver(true);
        }}
        onDragOver={(event) => {
          event.preventDefault();
          setIsDraggingOver(true);
        }}
        onDragLeave={(event) => {
          event.preventDefault();
          setIsDraggingOver(false);
        }}
        onDrop={async (event) => {
          event.preventDefault();
          event.stopPropagation();
          setIsDraggingOver(false);
          console.log('[POMA/RAG] drop zone onDrop fired', {
            fileCount: event.dataTransfer?.files?.length ?? 0,
          });
          await uploadDroppedFiles(event.dataTransfer.files);
        }}
      >
        <div className="mb-2 text-sm text-text-primary">{localize('com_sidepanel_rag_dropzone')}</div>
        <div className="mb-3 text-xs text-text-secondary">
          {localize('com_sidepanel_rag_dropzone_hint')}
        </div>
        <button
          type="button"
          className="btn btn-neutral border-token-border-light relative h-9 w-full rounded-lg font-medium"
          onClick={handleSelectFiles}
        >
          <div className="flex w-full items-center justify-center gap-1">
            <AttachmentIcon className="text-token-text-primary h-4 w-4" />
            {localize('com_sidepanel_rag_upload')}
          </div>
        </button>
      </div>

      <FileRow
        files={files}
        setFiles={setFiles}
        setFilesLoading={setRagFilesLoading}
        tool_resource={EToolResources.file_search}
        Wrapper={({ children }) => <div className="flex flex-wrap gap-2">{children}</div>}
      />

      <div className="space-y-3 rounded-lg border border-border-light bg-transparent p-3">
        <div className="space-y-1">
          <label className="text-xs font-medium text-text-primary" htmlFor="rag-top-k">
            {localize('com_sidepanel_rag_top_k')}
          </label>
          <input
            id="rag-top-k"
            type="number"
            min={MIN_TOP_K}
            step={1}
            value={sanitizeTopK(ragTopK)}
            onChange={(event) => {
              const parsed = Number.parseInt(event.target.value, 10);
              setRagTopK(sanitizeTopK(parsed));
            }}
            className="h-9 w-full rounded-lg border border-border-medium bg-transparent px-3 py-1.5 text-sm text-text-primary outline-none focus:ring-1 focus:ring-border-light"
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-text-primary" htmlFor="rag-filter">
            {localize('com_sidepanel_rag_filter')}
          </label>
          <input
            id="rag-filter"
            type="text"
            value={ragFilter}
            onChange={(event) => setRagFilter(event.target.value)}
            placeholder={localize('com_sidepanel_rag_filter_placeholder')}
            className="h-9 w-full rounded-lg border border-border-medium bg-transparent px-3 py-1.5 text-sm text-text-primary outline-none placeholder:text-text-secondary-alt focus:ring-1 focus:ring-border-light"
          />
        </div>
      </div>
    </div>
  );
}
