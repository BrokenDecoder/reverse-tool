import type { DefaultTreeAdapterTypes as Tree } from 'parse5';

type Element = Tree.Element;
interface Panel { id: string; initial: boolean; tab: boolean; hover: boolean; dialog: boolean }
interface Trigger { panel: Panel; group?: number; vertical?: boolean; hover?: boolean }
const attr = (node: Element, name: string) => node.attrs.find(a => a.name === name)?.value;
const has = (node: Element, name: string) => attr(node, name) !== undefined;
const disabled = (node: Element) => has(node, 'disabled') || attr(node, 'aria-disabled')?.toLowerCase() === 'true';

function ancestor(node: Element, predicate: (parent: Element) => boolean) {
  for (let p = node.parentNode; p && 'tagName' in p; p = p.parentNode) if (predicate(p)) return p;
}

// Match the textContent-based label recorded by explore.ts, including nested spans.
function label(node: Element) {
  const name = attr(node, 'aria-label') || attr(node, 'title');
  if (name) return name.trim().slice(0, 80);
  const stack = [...node.childNodes].reverse();
  let text = '';
  while (stack.length && text.length < 80) {
    const child = stack.pop()!;
    if ('value' in child) text = (text + child.value).trimStart().replace(/\s+/g, ' ');
    else if ('tagName' in child) for (let i = child.childNodes.length - 1; i >= 0; i--) stack.push(child.childNodes[i]!);
  }
  return text.trim().slice(0, 80);
}

export function createControls(nodes: readonly Element[], hoverLabels: Set<string>) {
  const ids = new Map<string, Element | null>();
  const panels = new Map<Element, Panel>();
  const triggers = new Map<Element, Trigger>();
  const lists = new Map<Tree.ParentNode, Element[]>();
  const targets = new Map<Element, Element>();
  for (const node of nodes) {
    const id = attr(node, 'id');
    if (id) ids.set(id, ids.has(id) ? null : node);
  }
  for (const node of nodes) {
    const id = attr(node, 'aria-controls')?.trim();
    if (!id || /\s/.test(id)) continue;
    const target = ids.get(id);
    if (!target || target === node || ancestor(node, p => p === target)) continue;
    if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || target.namespaceURI !== node.namespaceURI) continue;
    if (/^(input|textarea|select|form|summary)$/.test(node.tagName) || has(node, 'form')) continue;
    if (node.tagName === 'button' && attr(node, 'type')?.toLowerCase() !== 'button' &&
        (has(node, 'type') || ancestor(node, p => p.tagName === 'form'))) continue;
    targets.set(node, target);
    if (attr(node, 'role') !== 'tab' || !node.parentNode) continue;
    const list = ancestor(node, p => attr(p, 'role') === 'tablist') ?? node.parentNode;
    const group = lists.get(list) ?? [];
    group.push(node);
    lists.set(list, group);
  }

  // Assign one selected tab per list, even with missing or inconsistent snapshots.
  let group = 0;
  for (const [list, tabs] of lists) {
    const available = tabs.filter(t => !disabled(t) && !has(t, 'hidden'));
    const selected = available.find(t => attr(t, 'aria-selected') === 'true') ?? available.find(t => {
      const panel = targets.get(t)!;
      return !has(panel, 'hidden') && attr(panel, 'aria-hidden') !== 'true' && !has(panel, 'inert');
    }) ?? available[0] ?? tabs.find(t => attr(t, 'aria-selected') === 'true');
    const vertical = 'tagName' in list && attr(list, 'aria-orientation') === 'vertical';
    for (const tab of tabs) {
      const target = targets.get(tab)!;
      const panel = { id: attr(target, 'id')!, initial: tab === selected, tab: true, dialog: false, hover: false };
      panels.set(target, panel);
      triggers.set(tab, { panel, group, vertical });
    }
    group++;
  }
  for (const [node, target] of targets) {
    const dialog = target.tagName === 'dialog';
    if (panels.get(target)?.tab || (!dialog && !has(node, 'aria-expanded'))) continue;
    const initial = dialog ? has(target, 'open') : attr(node, 'aria-expanded') === 'true';
    const panel = panels.get(target) ?? { id: attr(target, 'id')!, initial, dialog, tab: false, hover: false };
    const hover = !dialog && hoverLabels.size > 0 && hoverLabels.has(label(node));
    panel.hover ||= hover;
    panels.set(target, panel);
    triggers.set(node, { panel, hover });
  }

  return (node: Element) => {
    const props: string[] = [];
    const skip = new Set<string>();
    function dynamic(name: string, value: string) {
      skip.add(name.toLowerCase());
      props.push(`${name}={${value}}`);
    }
    const trigger = triggers.get(node);
    const panel = panels.get(node);
    const control = trigger?.panel ?? panel;
    if (control) {
      const args = `${JSON.stringify(control.id)}, ${control.initial}`;
      const active = `panels.active(${args})`;
      const [on, off] = control.tab ? ['active', 'inactive'] : ['open', 'closed'];
      if ([on, off].includes(attr(node, 'data-state') ?? '')) dynamic('data-state', `${active} ? "${on}" : "${off}"`);
      if (trigger) {
        if (control.tab) {
          dynamic('aria-selected', active);
          dynamic('tabIndex', disabled(node) ? '-1' : `${active} ? 0 : -1`);
          props.push(`{...panels.tabProps(${trigger.group}, ${trigger.vertical})}`);
        } else {
          dynamic('aria-expanded', active);
          if (node.tagName !== 'button') {
            if (!has(node, 'role')) props.push('role="button"');
            if (!has(node, 'tabindex')) dynamic('tabIndex', disabled(node) ? '-1' : '0');
          }
          props.push(`{...panels.triggerProps(${args}, ${trigger.hover})}`);
        }
      } else {
        dynamic('hidden', `!${active}`);
        if (has(node, 'aria-hidden')) dynamic('aria-hidden', `!${active}`);
        if (has(node, 'inert')) dynamic('inert', `!${active}`);
        if (control.dialog) {
          skip.add('open');
          props.push(`{...panels.dialogProps(${args})}`);
        } else if (!control.tab) props.push(`{...panels.contentProps(${args}, ${control.hover})}`);
      }
    } else if (node.tagName === 'button' && !disabled(node) && !has(node, 'form') &&
               !/^(submit|reset)$/i.test(attr(node, 'type') ?? '') && /^(close|dismiss)( dialog| modal)?$/i.test(label(node))) {
      const dialog = ancestor(node, p => p.tagName === 'dialog' || p.tagName === 'form');
      if (dialog && panels.get(dialog)?.dialog) props.push('onClick={panels.closeDialog}');
    }
    return { props, skip, usesPanels: props.length > 0 };
  };
}
