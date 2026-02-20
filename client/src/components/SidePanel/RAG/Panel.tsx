import { useRef, useState } from 'react';
import { AttachmentIcon } from '@librechat/client';
import { EToolResources } from 'librechat-data-provider';
import { useRecoilState } from 'recoil';
import type { ExtendedFile } from '~/common';
import FileRow from '~/components/Chat/Input/Files/FileRow';
import { useFileHandling, useLocalize } from '~/hooks';
import { useChatContext } from '~/Providers';
import store from '~/store';

const DEFAULT_TOP_K = 5;
const MIN_TOP_K = 1;

const sanitizeTopK = (value: number) => {
  if (!Number.isFinite(value)) {
    return DEFAULT_TOP_K;
  }
  return Math.max(MIN_TOP_K, Math.trunc(value));
};

export default function RAGPanel() {
  const localize = useLocalize();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { setFilesLoading } = useChatContext();
  const [files, setFiles] = useState<Map<string, ExtendedFile>>(new Map());
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [ragTopK, setRagTopK] = useRecoilState(store.ragTopK);
  const [ragFilter, setRagFilter] = useRecoilState(store.ragFilter);

  const { handleFiles, handleFileChange } = useFileHandling({
    fileSetter: setFiles,
    additionalMetadata: { rag_global: 'true' },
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
    setFilesLoading(true);
    await handleFiles(droppedFiles, EToolResources.file_search);
  };

  return (
    <div className="w-full space-y-3">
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
          setIsDraggingOver(false);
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
        <input
          multiple={true}
          type="file"
          style={{ display: 'none' }}
          tabIndex={-1}
          ref={fileInputRef}
          onChange={(event) => handleFileChange(event, EToolResources.file_search)}
        />
      </div>

      <FileRow
        files={files}
        setFiles={setFiles}
        setFilesLoading={setFilesLoading}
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
