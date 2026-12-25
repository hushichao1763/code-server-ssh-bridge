import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

let bundle: Record<string, string> = {};
let initialized = false;

export function isChinese(): boolean {
  const setting = vscode.workspace
    .getConfiguration('sshBridge')
    .get<string>('language', 'auto');
  if (setting === 'zh-cn' || setting === 'zh-hans') {
    return true;
  }
  if (setting === 'en') {
    return false;
  }
  return (vscode.env.language || 'en').toLowerCase().startsWith('zh');
}

export function initI18n(extensionPath: string): void {
  if (initialized) {
    return;
  }
  initialized = true;
  if (!isChinese()) {
    return;
  }
  const candidates = [
    path.join(extensionPath, 'l10n', 'bundle.l10n.zh-cn.json'),
    path.join(extensionPath, 'l10n', 'bundle.l10n.zh-hans.json'),
  ];
  for (const file of candidates) {
    try {
      bundle = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, string>;
      return;
    } catch {
      // try next locale file
    }
  }
}

/** Translate a runtime message; {0}, {1}, ... are positional placeholders. */
export function t(message: string, ...args: Array<string | number | boolean>): string {
  let text = isChinese() ? bundle[message] ?? message : message;
  for (let i = 0; i < args.length; i++) {
    text = text.replace(new RegExp('\\{' + i + '\\}', 'g'), String(args[i]));
  }
  return text;
}
