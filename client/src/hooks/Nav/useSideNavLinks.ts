import { useEffect, useMemo } from 'react';
import { useRecoilState } from 'recoil';
import { Blocks, MCPIcon, AttachmentIcon } from '@librechat/client';
import {
  Permissions,
  EModelEndpoint,
  PermissionTypes,
  isParamEndpoint,
  isAgentsEndpoint,
  isAssistantsEndpoint,
} from 'librechat-data-provider';
import {
  Database,
  Search,
  Bookmark,
  Settings2,
  ArrowRightToLine,
  MessageSquareQuote,
} from 'lucide-react';
import type { TInterfaceConfig, TEndpointsConfig } from 'librechat-data-provider';
import MCPBuilderPanel from '~/components/SidePanel/MCPBuilder/MCPBuilderPanel';
import type { NavLink, RagUploadProgressState } from '~/common';
import AgentPanelSwitch from '~/components/SidePanel/Agents/AgentPanelSwitch';
import BookmarkPanel from '~/components/SidePanel/Bookmarks/BookmarkPanel';
import PanelSwitch from '~/components/SidePanel/Builder/PanelSwitch';
import PromptsAccordion from '~/components/Prompts/PromptsAccordion';
import Parameters from '~/components/SidePanel/Parameters/Panel';
import RAGPanel from '~/components/SidePanel/RAG/Panel';
import { MemoryPanel } from '~/components/SidePanel/Memories';
import FilesPanel from '~/components/SidePanel/Files/Panel';
import { useHasAccess, useMCPServerManager } from '~/hooks';
import store from '~/store';

function getRagProgressIndicator(progressState: RagUploadProgressState) {
  if (!progressState || progressState.state === 'idle') {
    return undefined;
  }

  const statuses = Object.values(progressState.files ?? {});
  if (statuses.length === 0) {
    return undefined;
  }

  const total = statuses.length;

  if (progressState.state === 'cooldown') {
    return {
      active: true,
      state: 'cooldown' as const,
      total,
      notStarted: 0,
      inProgress: 0,
      finished: total,
      redPct: 0,
      yellowPct: 0,
      greenPct: 100,
    };
  }

  let notStarted = 0;
  let inProgress = 0;
  let finished = 0;

  for (const status of statuses) {
    if (status === 'finished') {
      finished += 1;
    } else if (status === 'in_progress') {
      inProgress += 1;
    } else {
      notStarted += 1;
    }
  }

  return {
    active: true,
    state: 'running' as const,
    total,
    notStarted,
    inProgress,
    finished,
    redPct: (notStarted / total) * 100,
    yellowPct: (inProgress / total) * 100,
    greenPct: (finished / total) * 100,
  };
}

export default function useSideNavLinks({
  hidePanel,
  keyProvided,
  endpoint,
  endpointType,
  interfaceConfig,
  endpointsConfig,
}: {
  hidePanel: () => void;
  keyProvided: boolean;
  endpoint?: EModelEndpoint | null;
  endpointType?: EModelEndpoint | null;
  interfaceConfig: Partial<TInterfaceConfig>;
  endpointsConfig: TEndpointsConfig;
}) {
  const [ragEnabled, setRagEnabled] = useRecoilState(store.ragEnabled);
  const [ragUploadProgress, setRagUploadProgress] = useRecoilState(store.ragUploadProgress);
  const hasAccessToPrompts = useHasAccess({
    permissionType: PermissionTypes.PROMPTS,
    permission: Permissions.USE,
  });
  const hasAccessToBookmarks = useHasAccess({
    permissionType: PermissionTypes.BOOKMARKS,
    permission: Permissions.USE,
  });
  const hasAccessToMemories = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.USE,
  });
  const hasAccessToReadMemories = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.READ,
  });
  const hasAccessToAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.USE,
  });
  const hasAccessToCreateAgents = useHasAccess({
    permissionType: PermissionTypes.AGENTS,
    permission: Permissions.CREATE,
  });
  const hasAccessToUseMCPSettings = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.USE,
  });
  const hasAccessToCreateMCP = useHasAccess({
    permissionType: PermissionTypes.MCP_SERVERS,
    permission: Permissions.CREATE,
  });
  const hasAccessToFileSearch = useHasAccess({
    permissionType: PermissionTypes.FILE_SEARCH,
    permission: Permissions.USE,
  });
  const { availableMCPServers } = useMCPServerManager();
  const ragProgressIndicator = useMemo(
    () => getRagProgressIndicator(ragUploadProgress),
    [ragUploadProgress],
  );

  useEffect(() => {
    if (ragUploadProgress.state !== 'cooldown' || !ragUploadProgress.cooldownUntil) {
      return;
    }

    const delay = Math.max(0, ragUploadProgress.cooldownUntil - Date.now());
    const timeoutId = window.setTimeout(() => {
      setRagUploadProgress((prev) => {
        if (prev.state !== 'cooldown' || !prev.cooldownUntil) {
          return prev;
        }
        if (prev.cooldownUntil > Date.now()) {
          return prev;
        }
        return {
          batchId: prev.batchId,
          state: 'idle',
          files: {},
          cooldownUntil: undefined,
        };
      });
    }, delay + 10);

    return () => window.clearTimeout(timeoutId);
  }, [ragUploadProgress, setRagUploadProgress]);

  const Links = useMemo(() => {
    const links: NavLink[] = [];
    if (
      isAssistantsEndpoint(endpoint) &&
      ((endpoint === EModelEndpoint.assistants &&
        endpointsConfig?.[EModelEndpoint.assistants] &&
        endpointsConfig[EModelEndpoint.assistants].disableBuilder !== true) ||
        (endpoint === EModelEndpoint.azureAssistants &&
          endpointsConfig?.[EModelEndpoint.azureAssistants] &&
          endpointsConfig[EModelEndpoint.azureAssistants].disableBuilder !== true)) &&
      keyProvided
    ) {
      links.push({
        title: 'com_sidepanel_assistant_builder',
        label: '',
        icon: Blocks,
        id: EModelEndpoint.assistants,
        Component: PanelSwitch,
      });
    }

    if (
      endpointsConfig?.[EModelEndpoint.agents] &&
      hasAccessToAgents &&
      hasAccessToCreateAgents &&
      endpointsConfig[EModelEndpoint.agents].disableBuilder !== true
    ) {
      links.push({
        title: 'com_sidepanel_agent_builder',
        label: '',
        icon: Blocks,
        id: EModelEndpoint.agents,
        Component: AgentPanelSwitch,
      });
    }

    if (hasAccessToPrompts) {
      links.push({
        title: 'com_ui_prompts',
        label: '',
        icon: MessageSquareQuote,
        id: 'prompts',
        Component: PromptsAccordion,
      });
    }

    if (hasAccessToMemories && hasAccessToReadMemories) {
      links.push({
        title: 'com_ui_memories',
        label: '',
        icon: Database,
        id: 'memories',
        Component: MemoryPanel,
      });
    }

    if (
      interfaceConfig.parameters === true &&
      isParamEndpoint(endpoint ?? '', endpointType ?? '') === true &&
      !isAgentsEndpoint(endpoint) &&
      keyProvided
    ) {
      links.push({
        title: 'com_sidepanel_parameters',
        label: '',
        icon: Settings2,
        id: 'parameters',
        Component: Parameters,
      });
    }

    if (hasAccessToFileSearch) {
      links.push({
        title: 'com_sidepanel_rag',
        label: '',
        icon: Search,
        id: 'rag',
        Component: RAGPanel,
        progressIndicator: ragProgressIndicator,
        toggle: {
          checked: ragEnabled,
          onCheckedChange: setRagEnabled,
          ariaLabel: 'com_sidepanel_rag_toggle',
        },
      });
    }

    links.push({
      title: 'com_sidepanel_attach_files',
      label: '',
      icon: AttachmentIcon,
      id: 'files',
      Component: FilesPanel,
    });

    if (hasAccessToBookmarks) {
      links.push({
        title: 'com_sidepanel_conversation_tags',
        label: '',
        icon: Bookmark,
        id: 'bookmarks',
        Component: BookmarkPanel,
      });
    }

    if (
      (hasAccessToUseMCPSettings && availableMCPServers && availableMCPServers.length > 0) ||
      hasAccessToCreateMCP
    ) {
      links.push({
        title: 'com_nav_setting_mcp',
        label: '',
        icon: MCPIcon,
        id: 'mcp-builder',
        Component: MCPBuilderPanel,
      });
    }

    links.push({
      title: 'com_sidepanel_hide_panel',
      label: '',
      icon: ArrowRightToLine,
      onClick: hidePanel,
      id: 'hide-panel',
    });

    return links;
  }, [
    endpoint,
    endpointsConfig,
    keyProvided,
    hasAccessToAgents,
    hasAccessToCreateAgents,
    hasAccessToPrompts,
    hasAccessToMemories,
    hasAccessToReadMemories,
    interfaceConfig.parameters,
    endpointType,
    hasAccessToBookmarks,
    hasAccessToFileSearch,
    availableMCPServers,
    hasAccessToUseMCPSettings,
    hasAccessToCreateMCP,
    ragProgressIndicator,
    ragEnabled,
    setRagEnabled,
    hidePanel,
  ]);

  return Links;
}
