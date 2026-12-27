/** Asks before the app closes on running work, and says that it waits for that work when told to. */
import { useEffect, useId } from 'react';
import { closeHeldUp, closeList, closeQuestion, closeWaiting, closeWhenDone, type CloseChoice, type CloseState } from '@shared/closing';
import { invoke } from '../api';
import { toastError, useStore } from '../store';
import { Button, Icon, Modal } from './ui';

export function CloseWarning() {
  const closing = useStore((s) => s.closing);
  const waiting = closing?.phase === 'waiting' ? closing : null;
  const answer = (choice: CloseChoice) => {
    if (closing) void invoke('closing:answer', { id: closing.id, choice }).catch(toastError);
  };
  return (
    <>
      <div className={`close-wait${waiting ? '' : ' is-empty'}`}>
        {/* Always in the page: a screen reader reads out what changes in a status, not one that appears. */}
        <div role="status">
          {waiting && <span>{closeWaiting(waiting.work)}</span>}
          {waiting && closeHeldUp(waiting.work).map((line) => <strong key={line}><Icon name="alert" size={13} /> {line}</strong>)}
        </div>
        {waiting && <Button size="sm" onClick={() => answer('keep')}>Keep it open</Button>}
      </div>
      {closing?.phase === 'asking' && <CloseQuestion state={closing} answer={answer} />}
    </>
  );
}

function CloseQuestion({ state: { id, again, work }, answer }: { state: CloseState; answer: (choice: CloseChoice) => void }) {
  const bodyId = useId();
  useEffect(() => { void invoke('closing:shown', { id }).catch(toastError); }, [id]);
  return (
    <Modal
      title={again ? 'Still close Vocs Code?' : 'Close Vocs Code?'}
      width={500}
      closeLabel="Dismiss"
      dialogProps={{ 'aria-describedby': bodyId, className: 'close-question' }}
      onClose={() => answer('keep')}
      footer={
        <>
          <Button size="sm" onClick={() => answer('close')}>{work.length ? 'Close anyway' : 'Close'}</Button>
          <span className="spacer" />
          {work.length > 0 && <Button size="sm" onClick={() => answer('wait')}>{closeWhenDone(work)}</Button>}
          <Button size="sm" variant="primary" autoFocus onClick={() => answer('keep')}>Keep it open</Button>
        </>
      }
    >
      <div id={bodyId}>
        <p>{closeQuestion(work)}</p>
        {work.length > 0 && <ul>{closeList(work).map((line, index) => <li key={index}>{line}</li>)}</ul>}
        {closeHeldUp(work).map((line) => <p key={line} className="callout warn">{line}</p>)}
      </div>
    </Modal>
  );
}
