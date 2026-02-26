import * as AccordionPrimitive from '@radix-ui/react-accordion';
import {
  AccordionContent,
  AccordionItem,
  TooltipAnchor,
  Accordion,
  Button,
  Switch,
} from '@librechat/client';
import type { NavLink, NavProps } from '~/common';
import { ActivePanelProvider, useActivePanel } from '~/Providers';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

function ProgressOverlay({ link }: { link: NavProps['links'][number] }) {
  const indicator = link.progressIndicator;
  if (!indicator?.active) {
    return null;
  }

  return (
    <span className="pointer-events-none absolute inset-0 overflow-hidden rounded-md" aria-hidden="true">
      <span className="absolute inset-0 bg-surface-secondary opacity-60" />
      <span className="absolute inset-0 flex">
        {indicator.redPct > 0 && (
          <span
            className="h-full bg-red-500/30 transition-all duration-300"
            style={{ width: `${indicator.redPct}%` }}
          />
        )}
        {indicator.yellowPct > 0 && (
          <span
            className="h-full bg-yellow-400/30 transition-all duration-300"
            style={{ width: `${indicator.yellowPct}%` }}
          />
        )}
        {indicator.greenPct > 0 && (
          <span
            className="h-full bg-green-500/30 transition-all duration-300"
            style={{ width: `${indicator.greenPct}%` }}
          />
        )}
      </span>
    </span>
  );
}

function NavContent({ links, isCollapsed, resize }: Omit<NavProps, 'defaultActive'>) {
  const localize = useLocalize();
  const { active, setActive } = useActivePanel();
  const getVariant = (link: NavLink) => (link.id === active ? 'default' : 'ghost');

  return (
    <div
      data-collapsed={isCollapsed}
      className="bg-token-sidebar-surface-primary hide-scrollbar group flex-shrink-0 overflow-x-hidden"
    >
      <div className="h-full">
        <div className="flex h-full min-h-0 flex-col">
          <div className="flex h-full min-h-0 flex-col opacity-100 transition-opacity">
            <div className="scrollbar-trigger relative h-full w-full flex-1 items-start border-white/20">
              <div className="flex h-full w-full flex-col gap-1 px-3 py-2.5 group-[[data-collapsed=true]]:items-center group-[[data-collapsed=true]]:justify-center group-[[data-collapsed=true]]:px-2">
                {links.map((link, index) => {
                  const variant = getVariant(link);
                  return isCollapsed ? (
                    <TooltipAnchor
                      description={localize(link.title)}
                      side="left"
                      key={`nav-link-${index}`}
                      render={
                        <Button
                          variant="ghost"
                          size="icon"
                          className="relative overflow-hidden"
                          onClick={(e) => {
                            if (link.onClick) {
                              link.onClick(e);
                              setActive('');
                              return;
                            }
                            setActive(link.id);
                            resize && resize(25);
                          }}
                        >
                          <ProgressOverlay link={link} />
                          <link.icon className="relative z-10 h-4 w-4 text-text-secondary" />
                          <span className="sr-only">{localize(link.title)}</span>
                        </Button>
                      }
                    />
                  ) : (
                    <Accordion
                      key={index}
                      type="single"
                      value={active}
                      onValueChange={setActive}
                      collapsible
                    >
                      <AccordionItem value={link.id} className="w-full border-none">
                        <AccordionPrimitive.Header asChild>
                          <div className="flex w-full items-center gap-2">
                            <AccordionPrimitive.Trigger asChild>
                              <Button
                                variant="outline"
                                size="sm"
                                className="relative w-full flex-1 justify-start overflow-hidden bg-transparent text-text-secondary data-[state=open]:bg-surface-secondary data-[state=open]:text-text-primary"
                                onClick={(e) => {
                                  if (link.onClick) {
                                    link.onClick(e);
                                    setActive('');
                                  }
                                }}
                              >
                                <ProgressOverlay link={link} />
                                <link.icon className="relative z-10 mr-2 h-4 w-4" aria-hidden="true" />
                                <span className="relative z-10">{localize(link.title)}</span>
                                {link.label != null && link.label && (
                                  <span
                                    className={cn(
                                      'relative z-10 ml-auto opacity-100 transition-all duration-300 ease-in-out',
                                      variant === 'default' ? 'text-text-primary' : '',
                                    )}
                                  >
                                    {link.label}
                                  </span>
                                )}
                              </Button>
                            </AccordionPrimitive.Trigger>
                            {link.toggle && (
                              <div
                                className="flex h-full items-center px-1"
                                onClick={(event) => event.stopPropagation()}
                                onPointerDown={(event) => event.stopPropagation()}
                                onKeyDown={(event) => event.stopPropagation()}
                              >
                                <Switch
                                  checked={link.toggle.checked}
                                  onCheckedChange={link.toggle.onCheckedChange}
                                  aria-label={localize(link.toggle.ariaLabel)}
                                  disabled={link.toggle.disabled}
                                />
                              </div>
                            )}
                          </div>
                        </AccordionPrimitive.Header>

                        <AccordionContent className="bg-token-sidebar-surface-primary w-full text-text-primary">
                          {link.Component && <link.Component />}
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function Nav({ links, isCollapsed, resize, defaultActive }: NavProps) {
  return (
    <ActivePanelProvider defaultActive={defaultActive}>
      <NavContent links={links} isCollapsed={isCollapsed} resize={resize} />
    </ActivePanelProvider>
  );
}
