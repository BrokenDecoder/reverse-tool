import { createContext, useContext, useLayoutEffect, useRef, useState,
  type KeyboardEvent, type MouseEvent, type ReactNode, type SyntheticEvent } from 'react';

type State = Record<string, boolean>;
const PanelContext = createContext<ReturnType<typeof usePanelState> | null>(null);
const disabled = (el: HTMLElement) => el.matches(':disabled, [disabled], [aria-disabled="true" i]');
const target = (el: HTMLElement) => el.getAttribute('aria-controls')!.trim();

function activate(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  if (!event.repeat) event.currentTarget.click();
}

function usePanelState(scope: Document | ShadowRoot) {
  const [panels, update] = useState<State>({});
  const openers = useRef(new Map<string, HTMLElement>());
  const hovering = useRef(new Map<string, number | undefined>());
  const active = (id: string, initial: boolean) => Object.hasOwn(panels, id) ? panels[id] : initial;
  const show = (id: string, visible: boolean) => update(prev => ({ ...prev, [id]: visible }));
  const toggle = (id: string, initial: boolean) => update(prev => ({ ...prev, [id]: !(Object.hasOwn(prev, id) ? prev[id] : initial) }));
  const select = (id: string, group: string[]) => update(prev => ({ ...prev, ...Object.fromEntries(group.map(key => [key, key === id])) }));

  function tabProps(group: number, vertical: boolean) {
    // Only the generator's numeric list index enters the selector. IDs remain literal data.
    const members = () => Array.from(scope.querySelectorAll<HTMLElement>(`[data-mirror-tab="${group}"]`));
    return {
      'data-mirror-tab': group,
      onClick(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        const tab = event.currentTarget;
        if (!disabled(tab)) select(target(tab), members().map(target));
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        const tab = event.currentTarget;
        if (event.target !== tab || event.altKey || event.ctrlKey || event.metaKey || disabled(tab)) return;
        const keys = vertical ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
        if (!vertical && getComputedStyle(tab).direction === 'rtl') keys.reverse();
        if (![...keys, 'Home', 'End'].includes(event.key)) return activate(event);
        event.preventDefault();
        const tabs = members().filter(t => !disabled(t) && !t.closest('[hidden], [inert]') && t.getClientRects().length);
        const index = tabs.indexOf(tab);
        if (index < 0) return;
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 :
          (index + (event.key === keys[0] ? -1 : 1) + tabs.length) % tabs.length;
        tabs[next].focus();
        tabs[next].click();
      },
    };
  }

  useLayoutEffect(() => {
    const timers = hovering.current;
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, []);

  function clearHover(id: string) {
    window.clearTimeout(hovering.current.get(id));
    hovering.current.delete(id);
  }

  function dismiss(id: string) {
    clearHover(id);
    show(id, false);
    openers.current.get(id)?.focus();
    openers.current.delete(id);
  }

  function contentProps(id: string, initial: boolean, hover: boolean) {
    return {
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        if (event.key !== 'Escape' || !active(id, initial) || event.defaultPrevented) return;
        event.preventDefault();
        dismiss(id);
      },
      onMouseEnter: hover ? () => {
        if (hovering.current.has(id)) {
          clearHover(id);
          hovering.current.set(id, undefined);
        }
      } : undefined,
      onMouseLeave: hover ? () => {
        if (!hovering.current.has(id)) return;
        // Allow a small gap between the trigger and its independently rendered panel.
        clearHover(id);
        hovering.current.set(id, window.setTimeout(() => {
          hovering.current.delete(id);
          show(id, false);
        }, 120));
      } : undefined,
    };
  }

  function triggerProps(id: string, initial: boolean, hover: boolean) {
    const content = contentProps(id, initial, hover);
    return {
      ...content,
      onMouseEnter: hover ? (event: MouseEvent<HTMLElement>) => {
        if (disabled(event.currentTarget)) return;
        content.onMouseEnter?.();
        if (active(id, initial)) return;
        openers.current.set(id, event.currentTarget);
        hovering.current.set(id, undefined);
        show(id, true);
      } : undefined,
      onClick(event: MouseEvent<HTMLElement>) {
        event.preventDefault();
        if (disabled(event.currentTarget)) return;
        openers.current.set(id, event.currentTarget);
        if (hovering.current.has(id)) clearHover(id); // pin a transient hover on click
        else toggle(id, initial);
      },
      onKeyDown(event: KeyboardEvent<HTMLElement>) {
        content.onKeyDown(event);
        if (event.target === event.currentTarget && !event.defaultPrevented) activate(event);
      },
    };
  }

  // The browser owns modal focus and Escape. Synchronize only after React has
  // removed hidden/inert, without taking over the inline style callback ref.
  useLayoutEffect(() => {
    for (const el of scope.querySelectorAll<HTMLDialogElement>('dialog[data-mirror-dialog]')) {
      if (!el.hidden && !el.open) el.showModal();
      if (el.hidden && el.open) el.close();
    }
  }, [panels, scope]);

  function dialogProps(id: string, initial: boolean) {
    return {
      'data-mirror-dialog': active(id, initial),
      onClose(event: SyntheticEvent<HTMLDialogElement>) {
        if (event.target === event.currentTarget && !event.currentTarget.open) dismiss(id);
      },
    };
  }
  function closeDialog(event: MouseEvent<HTMLButtonElement>) {
    event.preventDefault();
    event.currentTarget.closest('dialog')?.close();
  }

  return { active, toggle, select, show, tabProps, triggerProps, contentProps, dialogProps, closeDialog };
}

export function Controls({ children, scope = document }: { children: ReactNode; scope?: Document | ShadowRoot }) {
  const value = usePanelState(scope);
  return <PanelContext.Provider value={value}>{children}</PanelContext.Provider>;
}

export function usePanels() {
  const panels = useContext(PanelContext);
  if (!panels) throw new Error('usePanels requires a Controls provider');
  return panels;
}
