/** The worktree toggle and, when it is on, the new branch's prefix, name and base. */
import { Field, Icon, Spinner, Toggle } from '../ui';
import { CUSTOM_PREFIX, type WorkspaceBranch } from './useWorkspaceBranch';

export function WorkspaceSection({ workspace }: { workspace: WorkspaceBranch }) {
  const {
    folderIsRepo, setUseWorktree, isolate, prefixOptions, prefixChoice, choosePrefix, customPrefix, setCustomPrefix,
    branchName, setBranchName, autoSlug, nameSlug, branchPreview, suggesting, folderBranches, base, setBase
  } = workspace;

  return (
    <section className="ns-span2 ns-workspace">
      <Toggle
        checked={isolate}
        onChange={setUseWorktree}
        disabled={folderIsRepo !== true}
        label={
          <span className="ns-toggle-text">
            <span className="ns-toggle-title">Isolate in a git worktree</span>
            <span className="muted small">
              {folderIsRepo === false
                ? 'Unavailable — this folder is not a git repository.'
                : folderIsRepo === undefined
                  ? 'Checking the folder…'
                  : 'Work on a new branch in .vocs-code/worktrees. Your current checkout stays untouched.'}
            </span>
          </span>
        }
      />
      {isolate && (
        <div className="ns-worktree">
          <div className="ns-worktree-row">
            <div className="field">
              <span className="field-label">New branch</span>
              <div className="ns-branch-input">
                <select className="ns-branch-prefix" aria-label="Branch prefix" value={prefixChoice} onChange={(e) => choosePrefix(e.target.value)}>
                  {prefixOptions.map((p) => (
                    <option key={p} value={p}>
                      {p}/
                    </option>
                  ))}
                  <option value={CUSTOM_PREFIX}>Custom…</option>
                </select>
                {prefixChoice === CUSTOM_PREFIX && (
                  <>
                    <input
                      className="ns-branch-custom"
                      aria-label="Custom branch prefix"
                      value={customPrefix}
                      onChange={(e) => setCustomPrefix(e.target.value)}
                      placeholder="prefix"
                      autoFocus
                      // Sized to its text, so the "/" sits right after the prefix like the chip's.
                      style={{ width: `calc(${Math.max(customPrefix.length, 6)}ch + 12px)` }}
                    />
                    <span className="ns-branch-sep" aria-hidden="true">/</span>
                  </>
                )}
                <input className="ns-branch-name" aria-label="Branch name" value={branchName} onChange={(e) => setBranchName(e.target.value)} placeholder={autoSlug ?? 'session-name'} />
              </div>
            </div>
            <Field label="From">
              <select aria-label="Base branch" value={base} onChange={(e) => setBase(e.target.value)}>
                {!folderBranches.current && <option value="">Current HEAD</option>}
                {folderBranches.branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="ns-worktree-hint muted small">
            {branchPreview ? (
              <>
                <span className="row gap6">
                  <Icon name="branch" size={12} /> Creates <code>{branchPreview}</code> in <code>.vocs-code/worktrees/{nameSlug ?? '<session-name>'}</code>
                  {suggesting && <span className="row gap6" title="Naming the branch from what the first prompt asks for"><Spinner size={10} /> naming from your prompt…</span>}
                </span>
                {prefixChoice === CUSTOM_PREFIX && <span>The new prefix is saved to your prefixes when the session starts.</span>}
              </>
            ) : customPrefix.trim() ? (
              'Not a valid branch prefix: use letters, digits, ".", "_" or "-", with "/" between parts.'
            ) : (
              'Type a prefix, such as bug or team/feat.'
            )}
          </div>
        </div>
      )}
    </section>
  );
}
