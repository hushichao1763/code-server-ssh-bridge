import * as path from 'node:path';
import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import { SshConnection } from './connection';
import { t } from './i18n';
import { promisify } from './filesystem';

interface FolderItem extends vscode.QuickPickItem {
  itemKind: 'directory' | 'parent' | 'use';
  remotePath: string;
}

function normalizePath(input: string): string {
  const trimmed = input.trim() || '/';
  const value = trimmed.startsWith('/') ? trimmed : '/' + trimmed;
  return path.posix.normalize(value);
}

/**
 * Remote-SSH style folder browser: typing a path refreshes the directory list
 * below the input in real time; selecting a directory drills into it.
 */
export async function pickRemoteFolder(
  conn: SshConnection,
  initialPath: string,
  recent: string[] = [],
): Promise<string | undefined> {
  const sftp = await conn.sftp();
  return new Promise<string | undefined>((resolve) => {
  const qp = vscode.window.createQuickPick<FolderItem>();
  qp.placeholder = t('Enter a remote path or select a folder below (updates as you type)');
  qp.value = normalizePath(initialPath || `/home/${conn.config.username}`);
  qp.matchOnDescription = true;
  qp.ignoreFocusOut = true;
  qp.show();

  let timer: NodeJS.Timeout | undefined;
  let generation = 0;
  let suppress = false;
  let selected: string | undefined;
  let done = false;

  const finish = (value?: string): void => {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    selected = value;
    qp.hide();
    qp.dispose();
    resolve(value);
  };

  const refresh = async (rawValue: string): Promise<void> => {
    const gen = ++generation;
    const input = rawValue.trim() || '/';
    const endsWithSlash = input.endsWith('/');
    const dir = normalizePath(endsWithSlash ? input : path.posix.dirname(input));
    qp.busy = true;
    try {
      const entries = await promisify<ssh2.FileEntry[]>(sftp, 'readdir', dir);
      const dirs: FolderItem[] = [];
      for (const entry of entries) {
        if (entry.filename === '.' || entry.filename === '..') continue;
        const mode = entry.attrs.mode ?? 0;
        let isDir = (mode & 0o170000) === 0o040000;
        if ((mode & 0o170000) === 0o120000) {
          // Resolve symlinks so directory links are browsable.
          try {
            const st = await promisify<ssh2.Stats>(sftp, 'stat', path.posix.join(dir, String(entry.filename)));
            isDir = (st.mode ?? 0) & 0o040000 ? true : false;
          } catch {
            isDir = false;
          }
        }
        if (!isDir) continue;
        const full = path.posix.join(dir, String(entry.filename));
        dirs.push({
          itemKind: 'directory',
          label: `${entry.filename}/`,
          description: full,
          remotePath: full,
        });
      }
      dirs.sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }));
      const items: FolderItem[] = [];
      if (dir !== '/') {
        items.push({
          itemKind: 'parent',
          label: '..',
          description: path.posix.dirname(dir),
          remotePath: path.posix.dirname(dir),
        });
      }
      items.push(...dirs);
      items.push({
        itemKind: 'use',
        label: t('Use this path: {0}', input),
        description: recent.includes(dir) ? t('Recent folder') : '',
        remotePath: normalizePath(input),
      });
      if (gen === generation) {
        qp.items = items;
      }
    } catch (err) {
      if (gen === generation) {
        const message = err instanceof Error ? err.message : String(err);
        qp.items = [
          {
            itemKind: 'use',
            label: t('Use this path: {0}', input),
            description: t('Cannot list directory: {0}', message),
            remotePath: normalizePath(input),
          },
        ];
      }
    } finally {
      if (gen === generation) {
        qp.busy = false;
      }
    }
  };

  qp.onDidChangeValue((value) => {
    if (suppress) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void refresh(value), 120);
  });

  qp.onDidAccept(() => {
    const active = qp.activeItems[0] ?? qp.selectedItems[0];
    if (!active) {
      finish(normalizePath(qp.value));
      return;
    }
    if (active.itemKind === 'use') {
      finish(active.remotePath);
      return;
    }
    suppress = true;
    qp.value = active.remotePath + '/';
    suppress = false;
    void refresh(qp.value);
  });

  qp.onDidHide(() => finish(selected));

  void refresh(qp.value);
  });
}
