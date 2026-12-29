import { useLayoutEffect, useState, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { pages } from './pages';
import { Controls } from './controls';
import { playMotion, type MotionRecord } from './motion';

export interface PageVariant {
  path: string;
  title: string;
  css: string;
  Page: ComponentType;
  motion: MotionRecord[];
  html: Record<string, string>;
  body: Record<string, string>;
  profile: {
    name: string; width: number; height: number; deviceScaleFactor: number;
    locale?: string; colorScheme?: string; hasTouch?: boolean; isMobile?: boolean; reducedMotion?: string;
  };
}

const variants: PageVariant[] = pages;
const path = location.pathname + location.search;
const current = variants.some(page => page.path === path) ? path : variants[0].path;
const choices = variants.filter(page => page.path === current);
const dark = matchMedia('(prefers-color-scheme: dark)');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

function nearest() {
  const score = ({ profile: p }: PageVariant) => Math.abs(innerWidth - p.width) * 100 +
    Number(!!p.colorScheme && p.colorScheme !== (dark.matches ? 'dark' : 'light')) * 10 +
    Number(!!p.reducedMotion && p.reducedMotion !== (reduced.matches ? 'reduce' : 'no-preference')) * 2 +
    Number(!!p.locale && p.locale !== navigator.language) * 5 +
    Number(!!p.hasTouch !== (navigator.maxTouchPoints > 0)) + Math.abs(p.deviceScaleFactor - devicePixelRatio);
  return choices.reduce((best, next) => score(next) < score(best) ? next : best);
}

function App() {
  const [variant, select] = useState(nearest);
  const { Page, css, title, html, body } = variant;
  useLayoutEffect(() => {
    const update = () => select(nearest());
    window.addEventListener('resize', update);
    dark.addEventListener('change', update);
    reduced.addEventListener('change', update);
    return () => {
      window.removeEventListener('resize', update);
      dark.removeEventListener('change', update);
      reduced.removeEventListener('change', update);
    };
  }, []);
  useLayoutEffect(() => {
    document.title = title;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = css;
    document.head.append(link);
    const roots = [[document.documentElement, html], [document.body, body]] as const;
    for (const [el, attrs] of roots) for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return () => {
      link.remove();
      for (const [el, attrs] of roots) for (const key of Object.keys(attrs)) el.removeAttribute(key);
    };
  }, [variant]);
  useLayoutEffect(() => playMotion(variant.motion), [variant]);
  return <Controls key={variant.profile.name}><Page /></Controls>;
}

document.addEventListener('submit', event => event.preventDefault());
createRoot(document.body).render(<App />);
