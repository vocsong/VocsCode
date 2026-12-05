/**
 * Vocs Bots view: list, create, edit, and manage personal bots.
 * First-class sidebar destination separate from Projects/Recent and the existing Vox Bot assistant.
 */
import { useCallback, useEffect, useState } from 'react';
import type { BotProfile, JobProposal } from '../../../shared/bot-types';
import { invoke } from '../api';
import { useStore } from '../store';
import { Button, Icon, Spinner } from './ui';

interface BotsState {
  bots: BotProfile[];
  proposals: JobProposal[];
  loading: boolean;
  error?: string;
}

export function BotsView() {
  const setView = useStore((s) => s.setView);
  const toast = useStore((s) => s.toast);
  const [state, setState] = useState<BotsState>({ bots: [], proposals: [], loading: true });
  const [showArchived, setShowArchived] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      setState((s) => ({ ...s, loading: true, error: undefined }));
      const bots = await invoke('bots:list', {});
      const proposals = await invoke('bots:listProposals', {});
      setState({ bots, proposals, loading: false });
    } catch (e) {
      setState((s) => ({ ...s, loading: false, error: String(e) }));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const createFromTemplate = async () => {
    setCreating(true);
    try {
      const bot = await invoke('bots:createFromTemplate', { templateId: 'review-bot' });
      toast(`Created ${bot.name}`, 'success');
      await load();
    } catch (e) {
      toast(String(e), 'error');
    } finally {
      setCreating(false);
    }
  };

  const archiveBot = async (id: string) => {
    try {
      await invoke('bots:archive', { id });
      toast('Bot archived', 'success');
      await load();
    } catch (e) {
      toast(String(e), 'error');
    }
  };

  const unarchiveBot = async (id: string) => {
    try {
      await invoke('bots:unarchive', { id });
      toast('Bot restored', 'success');
      await load();
    } catch (e) {
      toast(String(e), 'error');
    }
  };

  const visibleBots = state.bots.filter((b) => (showArchived ? b.archived : !b.archived));
  const pendingProposals = state.proposals.filter((p) => p.status === 'pending');

  return (
    <div className="settings-view">
      <div className="settings-scroll">
        <div className="settings-title">
          <Button variant="ghost" size="sm" icon="arrowLeft" onClick={() => setView('chat')} title="Back" aria-label="Back to workspace" />
          <Icon name="bot" size={16} /> Vocs Bots
        </div>

        {state.loading ? (
          <div className="bots-loading">
            <Spinner size={24} />
            <span>Loading bots...</span>
          </div>
        ) : state.error ? (
          <div className="bots-error">
            <Icon name="warning" size={16} />
            <span>{state.error}</span>
            <Button size="sm" onClick={load}>Retry</Button>
          </div>
        ) : (
          <div className="bots-content">
            <div className="bots-header">
              <div className="bots-actions">
                <Button icon="plus" onClick={createFromTemplate} disabled={creating}>
                  {creating ? 'Creating...' : 'Create Review Bot'}
                </Button>
              </div>
              <label className="bots-toggle">
                <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} />
                Show archived
              </label>
            </div>

            {pendingProposals.length > 0 && (
              <div className="bots-section">
                <h3>Pending Proposals</h3>
                <div className="bots-proposals">
                  {pendingProposals.map((p) => (
                    <div key={p.id} className="bot-proposal-card">
                      <div className="proposal-header">
                        <span className="proposal-brief">{p.brief}</span>
                        <span className="proposal-status">pending</span>
                      </div>
                      <div className="proposal-meta">
                        <span>Project: {p.projectId}</span>
                        <span>Grants: {p.requestedGrants.length}</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {visibleBots.length === 0 ? (
              <div className="bots-empty">
                <Icon name="bot" size={32} />
                <h3>{showArchived ? 'No archived bots' : 'No bots yet'}</h3>
                <p>
                  {showArchived
                    ? 'Archived bots will appear here.'
                    : 'Create a Review Bot to get started with code review workflows.'}
                </p>
                {!showArchived && (
                  <Button icon="plus" onClick={createFromTemplate} disabled={creating}>
                    Create Review Bot
                  </Button>
                )}
              </div>
            ) : (
              <div className="bots-list">
                {visibleBots.map((bot) => (
                  <BotCard
                    key={bot.id}
                    bot={bot}
                    onArchive={() => archiveBot(bot.id)}
                    onUnarchive={() => unarchiveBot(bot.id)}
                  />
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function BotCard({ bot, onArchive, onUnarchive }: { bot: BotProfile; onArchive: () => void; onUnarchive: () => void }) {
  const formatDate = (ts: number) => new Date(ts).toLocaleDateString();

  return (
    <div className={`bot-card ${bot.archived ? 'archived' : ''}`}>
      <div className="bot-card-header">
        <div className="bot-card-name">
          <Icon name="bot" size={16} />
          <span>{bot.name}</span>
          {bot.archived && <span className="bot-archived-badge">Archived</span>}
        </div>
        <div className="bot-card-meta">
          <span className="bot-card-harness">{bot.defaultHarness}</span>
          <span className="bot-card-version">v{bot.version}</span>
        </div>
      </div>
      <div className="bot-card-role">{bot.role.slice(0, 150)}{bot.role.length > 150 ? '...' : ''}</div>
      <div className="bot-card-footer">
        <span className="bot-card-date">Created {formatDate(bot.createdAt)}</span>
        {bot.archived ? (
          <Button size="sm" variant="ghost" onClick={onUnarchive}>Restore</Button>
        ) : (
          <Button size="sm" variant="ghost" onClick={onArchive}>Archive</Button>
        )}
      </div>
    </div>
  );
}
