import { useSyncExternalStore } from 'react';
import { messages } from './messages';

export const languages = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'en', label: 'English' },
  { value: 'zh-TW', label: '繁體中文（台灣）' },
  { value: 'zh-HK', label: '繁體中文（香港）' },
] as const;
type Locale = typeof languages[number]['value'];
export type Message = keyof typeof messages;
const storageKey = 'studio-locale';
const listeners = new Set<() => void>();
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function initialLocale(): Locale {
  try {
    const saved = localStorage.getItem(storageKey);
    return languages.find(lang => lang.value === saved)?.value ?? 'zh-CN';
  } catch { return 'zh-CN'; }
}
let current = initialLocale();
export const locale = () => current;
export const useLocale = () => useSyncExternalStore(subscribe, locale, locale);
export function setLocale(value: string) {
  const next = languages.find(lang => lang.value === value);
  if (!next || next.value === current) return;
  current = next.value;
  try { localStorage.setItem(storageKey, current); } catch { /* Session only. */ }
  listeners.forEach(fn => fn());
}

export function t(key: Message, params: Record<string, string | number> = {}): string {
  const index = languages.findIndex(lang => lang.value === current);
  const text = messages[key][index];
  if (current === 'en' && params.n === 1) {
    if (key === '已附带 {n} 个附件') return 'Attached 1 file';
    if (key === '{n} 个命令') return '1 command';
    if (key === '修改 {n} 个文件') return 'Changed 1 file';
  }
  return text.replace(/\{(\w+)\}/g, (token, name) => String(params[name] ?? token));
}

// Translate known application messages only. Logs, questions and files stay verbatim.
export function systemText(value: string): string {
  if (Object.hasOwn(messages, value)) return t(value as Message);
  if (value.startsWith('目录不存在：')) return t('目录不存在') + ' · ' + value.slice(6);
  const status = /^(Gemini|Claude|Codex) (正在调度|正在核对结果)…$/.exec(value);
  if (status) return status[2] === '正在调度' ? t('{name} 正在调度', { name: status[1] }) + '…' : t('{name} 正在核对结果…', { name: status[1] });
  return value;
}
