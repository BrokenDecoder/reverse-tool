import { createElement, useLayoutEffect, useRef, useState, type ComponentType,
  type HTMLAttributes, type IframeHTMLAttributes, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Controls } from './controls';

interface Content {
  Page: ComponentType;
  css: string;
  html: Record<string, string>;
  body: Record<string, string>;
  title: string;
}

type HostProps = Omit<HTMLAttributes<HTMLElement>, 'content'> & { tag: string; inline?: string; content?: Content; children?: ReactNode };

export function Host({ tag, inline, content, children, ...props }: HostProps) {
  const host = useRef<HTMLElement>(null);
  const [root, setRoot] = useState<ShadowRoot>();
  useLayoutEffect(() => {
    const el = host.current!;
    el.style.cssText = inline ?? '';
    if (content) setRoot(el.shadowRoot ?? el.attachShadow({ mode: 'open' }));
  }, [content, inline]);
  return createElement(tag, { ...props, ref: host }, children, root && content && createPortal(
    <Controls scope={root}>
      {content.css && <style>{content.css}</style>}
      <content.Page />
    </Controls>, root));
}

type FrameProps = Omit<IframeHTMLAttributes<HTMLIFrameElement>, 'content'> & { path: string; inline?: string; content: Content };

export function Frame({ path, inline, content, ...props }: FrameProps) {
  const [doc, setDoc] = useState<Document>();
  useLayoutEffect(() => {
    if (!doc) return;
    doc.title = content.title;
    for (const [el, attrs] of [[doc.documentElement, content.html], [doc.body, content.body]] as const) {
      for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    }
    const prevent = (e: Event) => e.preventDefault();
    doc.addEventListener('submit', prevent);
    return () => doc.removeEventListener('submit', prevent);
  }, [doc, content]);
  const source = path === 'about:srcdoc' ? { srcDoc: '<!doctype html><body></body>' } : { src: path };
  return <>
    <iframe {...props} sandbox="allow-same-origin" {...source}
      ref={el => { if (el && inline) el.style.cssText = inline; }}
      onLoad={e => setDoc(e.currentTarget.contentDocument ?? undefined)} />
    {doc && createPortal(<style>{content.css}</style>, doc.head)}
    {doc && createPortal(<Controls scope={doc}><content.Page /></Controls>, doc.body)}
  </>;
}
