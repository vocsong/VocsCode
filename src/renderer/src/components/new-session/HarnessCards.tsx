/** The harness cards, grouped by integration type, each with its readiness. */
import { useId } from 'react';
import { HARNESS_GROUPS, harnessCardKey, harnessCardLabel } from '../../harness-cards';
import { useStore } from '../../store';
import { AcpPresetSelect } from '../AcpPresetSelect';
import { Badge, Spinner } from '../ui';
import type { HarnessChoice } from './useHarnessChoice';

export function HarnessCards({ choice, creating }: { choice: HarnessChoice; creating: boolean }) {
  const { settings, needsChoice, harness, sdk, chooseCard, acpAgent, setAcpAgent, selectedCard, descriptor, cardReadiness, selectedReadiness } = choice;
  const availability = useStore((s) => s.availability);
  const availabilityError = useStore((s) => s.availabilityError);
  const refreshAvailability = useStore((s) => s.refreshAvailability);
  const harnessCardsId = useId();

  return (
    <section className="ns-col">
      <div className="field">
        <span className="field-label">Harness</span>
        {needsChoice && <div role="status">Native loop is retired. Choose a harness to start.</div>}
        {availabilityError && <div className="field-hint">Could not check harnesses. <button type="button" className="link-btn" onClick={() => void refreshAvailability()}>Retry</button></div>}
        <div className="harness-cards">
          {HARNESS_GROUPS.map(({ type, cards }) => (
            <div key={type} className="harness-card-group" role="group" aria-label={type}>
              <span className="harness-card-group-label" aria-hidden="true">{type}</span>
              {cards.map((card) => {
                const { descriptor: h, runtime, name } = card;
                const key = harnessCardKey(card);
                const status = card === selectedCard ? selectedReadiness : cardReadiness(card);
                const showStatus = !!availability[h.id];
                const checking = !availability[h.id] && !availabilityError;
                const statusId = showStatus || checking ? `${harnessCardsId}-${key}` : undefined;
                const sdkCard = runtime === 'sdk';
                return (
                  <button
                    key={key}
                    type="button"
                    className={`harness-card ${!needsChoice && card === selectedCard ? 'active' : ''}`}
                    aria-pressed={!needsChoice && card === selectedCard}
                    aria-label={harnessCardLabel(card)}
                    aria-describedby={statusId}
                    title={sdkCard ? 'Opt in to the Pi SDK for this chat' : h.tagline}
                    disabled={runtime !== undefined && creating}
                    onClick={() => chooseCard(card)}
                  >
                    <span className="harness-card-name" title={name}>{name}</span>
                    <span className="harness-card-status" id={checking ? undefined : statusId}>
                      {showStatus ? <Badge tone={status.tone} title={status.next?.detail ?? status.summary}>{status.summary}</Badge> : checking && <>
                        <Spinner size={10} />
                        <span id={statusId} hidden>{status.summary}</span>
                      </>}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="field-hint">
          {sdk ? 'Uses the Pi SDK for this chat only, with the same Pi profile. CLI arguments do not apply.' : descriptor.description}
        </div>
      </div>
      {harness === 'acp' && (
        <AcpPresetSelect presets={settings.acpAgents} value={acpAgent} onChange={setAcpAgent} />
      )}
    </section>
  );
}
