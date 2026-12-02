/** "Switch harness": changes a session's harness in place, keeping its workspace, worktree, and transcript. */
import { useState, type ReactNode } from 'react';
import { HARNESS_BY_ID, HARNESSES } from '@shared/harness-meta';
import { hasOngoingWork } from '@shared/ongoing';
import type { AcpAgentPreset, HarnessId, SessionMeta } from '@shared/types';
import { canInvoke, invoke, invokeErrorMessage } from '../api';
import { harnessShort } from '../format';
import { useStore } from '../store';
import { AcpPresetMenuList } from './AcpPresetSelect';
import { Dropdown, Icon, MenuItem } from './ui';

const NO_ACP_PRESETS: AcpAgentPreset[] = [];

export function isSessionBusyForSwitch(session: SessionMeta): boolean {
  return (
    session.status === 'running' ||
    session.status === 'awaiting' ||
    session.status === 'starting' ||
    hasOngoingWork(session)
  );
}

export function switchHarnessDisabledReason(session: SessionMeta): string | undefined {
  if (!canInvoke('sessions:switchHarness')) return 'Harness switching is available on the desktop app.';
  if (session.archived) return 'Restore this session before switching harnesses.';
  if (isSessionBusyForSwitch(session)) return 'Wait for the current turn to finish before switching harnesses.';
  return undefined;
}

export function switchSessionHarness(
  session: SessionMeta,
  harness: HarnessId,
  toast: (text: string, tone?: 'info' | 'success' | 'error') => void,
  onSwitched?: (updated: SessionMeta) => void,
  acpAgent?: string
): void {
  if (harness === session.config.harness && (harness !== 'acp' || !acpAgent || acpAgent === session.config.acpAgent)) return;
  void invoke('sessions:switchHarness', { id: session.id, harness, ...(harness === 'acp' && acpAgent ? { acpAgent } : {}) })
    .then((updated) => {
      if (updated) {
        const preset = harness === 'acp' && acpAgent ? useStore.getState().settings?.acpAgents.find((a) => a.id === acpAgent)?.name : undefined;
        const label = preset ? `${harnessShort(updated.config.harness)} (${preset})` : harnessShort(updated.config.harness);
        toast(`Switched to ${label} in the same workspace`, 'success');
        onSwitched?.(updated);
      }
    })
    .catch((e) => toast(invokeErrorMessage(e), 'error'));
}

/** Harness list shared by the header dropdown and the composer model menu's drill-in view. */
export function SwitchHarnessOptions({
  session,
  close,
  onSwitched,
  onBack,
  showHeading = true
}: {
  session: SessionMeta;
  close: () => void;
  onSwitched?: (s: SessionMeta) => void;
  /** Provided by ModelMenu so drilling into ACP presets replaces the back button instead of stacking two. */
  onBack?: () => void;
  showHeading?: boolean;
}) {
  const availability = useStore((s) => s.availability);
  const availabilityError = useStore((s) => s.availabilityError);
  const refreshAvailability = useStore((s) => s.refreshAvailability);
  const acpAgents = useStore((s) => s.settings?.acpAgents ?? NO_ACP_PRESETS);
  const toast = useStore((s) => s.toast);
  const [pickingAcp, setPickingAcp] = useState(false);
  const h = HARNESS_BY_ID[session.config.harness];
  const reason = switchHarnessDisabledReason(session);

  if (pickingAcp) {
    return (
      <>
        <button type="button" className="menu-item model-menu-back" aria-label="Back to harnesses" onClick={() => setPickingAcp(false)}>
          <Icon name="arrowLeft" size={13} /> <span className="menu-item-label">ACP agent</span>
        </button>
        <AcpPresetMenuList
          presets={acpAgents}
          currentId={session.config.harness === 'acp' ? session.config.acpAgent : undefined}
          disabled={!!reason}
          onSelect={(preset) => {
            close();
            switchSessionHarness(session, 'acp', toast, onSwitched, preset.id);
          }}
        />
      </>
    );
  }

  return (
    <>
      {onBack && (
        <button type="button" className="menu-item model-menu-back" aria-label="Back" onClick={onBack}>
          <Icon name="arrowLeft" size={13} /> <span className="menu-item-label">Switch harness</span>
        </button>
      )}
      {showHeading && <MenuItem disabled>Switch harness (same workspace)</MenuItem>}
      {reason && <div className="run-more-note">{reason}</div>}
      {availabilityError && (
        <MenuItem onClick={() => { close(); void refreshAvailability(); }}>
          Could not check harnesses — retry
        </MenuItem>
      )}
      {[h, ...HARNESSES.filter((x) => x.id !== session.config.harness)].map((x) => {
        const av = availability[x.id];
        const unavailable = !!av && !av.available;
        const current = x.id === session.config.harness;
        const isAcp = x.id === 'acp';
        const noAcpPresets = isAcp && acpAgents.length === 0;
        const canDrillAcp = isAcp && !noAcpPresets && (!current || acpAgents.length > 1);
        const currentAcpName = current && isAcp ? acpAgents.find((a) => a.id === session.config.acpAgent)?.name : undefined;
        return (
          <MenuItem
            key={x.id}
            active={current}
            disabled={!!reason || unavailable || noAcpPresets || !!availabilityError}
            hint={
              current
                ? currentAcpName ? `Current · ${currentAcpName}` : 'Current'
                : unavailable
                  ? 'Not installed'
                  : noAcpPresets
                    ? 'No preset'
                    : undefined
            }
            trailing={canDrillAcp ? <Icon name="chevronRight" size={13} /> : undefined}
            onClick={() => {
              if (canDrillAcp) {
                setPickingAcp(true);
                return;
              }
              close();
              if (!current) switchSessionHarness(session, x.id, toast, onSwitched);
            }}
          >
            {harnessShort(x.id)}
          </MenuItem>
        );
      })}
    </>
  );
}

/** Header trigger dropdown for switching a session's harness in place. */
export function SwitchHarnessDropdown({
  session,
  onSwitched,
  trigger
}: {
  session: SessionMeta;
  onSwitched?: (s: SessionMeta) => void;
  trigger?: (open: boolean) => ReactNode;
}) {
  if (!canInvoke('sessions:switchHarness')) return null;
  const reason = switchHarnessDisabledReason(session);
  return (
    <Dropdown
      align="right"
      width={220}
      trigger={trigger ?? (() => (
        <button type="button" className="row-act-btn" title={reason ?? 'Switch harness (same workspace)'} aria-label="Switch harness">
          <Icon name="swap" size={15} />
        </button>
      ))}
    >
      {(close) => <SwitchHarnessOptions session={session} close={close} onSwitched={onSwitched} />}
    </Dropdown>
  );
}

/** Menu items variant used inside the File menu. */
export function SwitchHarnessItems({ session, onSwitched, close }: { session: SessionMeta; onSwitched?: (s: SessionMeta) => void; close: () => void }) {
  const availability = useStore((s) => s.availability);
  const availabilityError = useStore((s) => s.availabilityError);
  const refreshAvailability = useStore((s) => s.refreshAvailability);
  const acpAgents = useStore((s) => s.settings?.acpAgents ?? NO_ACP_PRESETS);
  const toast = useStore((s) => s.toast);
  if (!canInvoke('sessions:switchHarness')) return null;
  const reason = switchHarnessDisabledReason(session);
  return (
    <>
      <div className="menu-sep" />
      <MenuItem disabled>Switch harness</MenuItem>
      {availabilityError && (
        <MenuItem onClick={() => { close(); void refreshAvailability(); }}>
          Could not check harnesses — retry
        </MenuItem>
      )}
      {HARNESSES.flatMap((h) => {
        const av = availability[h.id];
        const unavailable = !!av && !av.available;
        if (h.id === 'acp') {
          return acpAgents
            .filter((preset) => !(session.config.harness === 'acp' && session.config.acpAgent === preset.id))
            .map((preset) => (
              <MenuItem
                key={`acp:${preset.id}`}
                disabled={!!reason || unavailable || !!availabilityError}
                hint={reason ? undefined : unavailable ? 'Not installed' : undefined}
                onClick={() => {
                  close();
                  switchSessionHarness(session, 'acp', toast, onSwitched, preset.id);
                }}
              >
                {`${harnessShort('acp')} · ${preset.name}`}
              </MenuItem>
            ));
        }
        if (h.id === session.config.harness) return [];
        return [(
          <MenuItem
            key={h.id}
            disabled={!!reason || unavailable || !!availabilityError}
            hint={reason ? undefined : unavailable ? 'Not installed' : undefined}
            onClick={() => {
              close();
              switchSessionHarness(session, h.id, toast, onSwitched);
            }}
          >
            {harnessShort(h.id)}
          </MenuItem>
        )];
      })}
    </>
  );
}
