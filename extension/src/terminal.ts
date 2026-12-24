import * as ssh2 from 'ssh2';
import * as vscode from 'vscode';
import { SshConnection } from './connection';

export class SshPseudoterminal implements vscode.Pseudoterminal {
  private readonly writeEmitter = new vscode.EventEmitter<string>();
  private readonly closeEmitter = new vscode.EventEmitter<number | void>();
  public readonly onDidWrite = this.writeEmitter.event;
  public readonly onDidClose = this.closeEmitter.event;

  private channel: ssh2.ClientChannel | null = null;
  private cols = 80;
  private rows = 24;
  private closing = false;

  constructor(
    private readonly connection: SshConnection,
    private readonly startupCommand?: string,
  ) {}

  async open(initialDimensions?: vscode.TerminalDimensions): Promise<void> {
    if (initialDimensions) {
      this.cols = initialDimensions.columns;
      this.rows = initialDimensions.rows;
    }
    try {
      const channel = await this.connection.shell({
        term: 'xterm-256color',
        cols: this.cols,
        rows: this.rows,
      });
      if (this.closing) {
        channel.end();
        return;
      }
      this.channel = channel;
      channel.on('data', (chunk: Buffer) => {
        this.writeEmitter.fire(chunk.toString('utf8').replace(/\r?\n/g, '\r\n'));
      });
      channel.stderr.on('data', (chunk: Buffer) => {
        this.writeEmitter.fire(chunk.toString('utf8').replace(/\r?\n/g, '\r\n'));
      });
      channel.on('close', () => {
        this.writeEmitter.fire('\r\n[SSH Bridge] Remote session closed.\r\n');
        this.closeEmitter.fire(0);
      });
      channel.on('error', (err: Error) => {
        this.writeEmitter.fire(`\r\n[SSH Bridge] ${err.message}\r\n`);
        this.closeEmitter.fire(1);
      });
      if (this.startupCommand) {
        channel.write(`${this.startupCommand}\r`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.writeEmitter.fire(`\r\n[SSH Bridge] Failed to open shell: ${message}\r\n`);
      this.closeEmitter.fire(1);
    }
  }

  handleInput(data: string): void {
    this.channel?.write(data);
  }

  setDimensions(dimensions: vscode.TerminalDimensions): void {
    this.cols = dimensions.columns;
    this.rows = dimensions.rows;
    this.channel?.setWindow(this.rows, this.cols, 0, 0);
  }

  close(): void {
    this.closing = true;
    if (this.channel) {
      this.channel.end();
      this.channel = null;
    }
  }
}
