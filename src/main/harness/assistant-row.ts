import type { TranscriptItem } from '../../shared/types';
import { shortId } from '../util/async';
import type { HarnessContext } from './types';

type AssistantItem = Extract<TranscriptItem, { kind: 'assistant' }>;
type Row = AssistantItem & { thinking: string };

/** The assistant row an adapter is writing: its id, its text and thinking, and the events that
 *  publish them. When a row opens and settles, and how it follows the harness's own snapshots, is
 *  the adapter's decision. */
export class AssistantRow {
  private row: Row | null = null;

  constructor(private readonly ctx: Pick<HarnessContext, 'emit'>, private readonly present = (row: Row): AssistantItem => ({ ...row })) {}

  get current(): Row | null {
    return this.row;
  }

  /** Starts a new row, even when one is open. */
  open(model?: string): Row {
    this.row = { id: shortId('a_'), kind: 'assistant', ts: Date.now(), text: '', thinking: '', streaming: true, model };
    this.publish(this.row);
    return this.row;
  }

  ensure(): Row {
    return this.row ?? this.open();
  }

  appendText(textDelta: string): void {
    const row = this.ensure();
    row.text += textDelta;
    this.ctx.emit({ type: 'item.delta', id: row.id, textDelta });
  }

  appendThinking(thinkingDelta: string): void {
    const row = this.ensure();
    row.thinking += thinkingDelta;
    this.ctx.emit({ type: 'item.delta', id: row.id, thinkingDelta });
  }

  publish(row: Row): void {
    this.ctx.emit({ type: 'item.upsert', item: this.present(row) });
  }

  /** Ends the open row, if any, even an empty one: a row left streaming keeps its turn's
   *  "Working…" header spinning after the turn has ended. */
  settle(model?: string): void {
    const { row } = this;
    if (!row) return;
    this.row = null;
    this.publish({ ...row, model: model ?? row.model, streaming: false });
  }
}
