/** Shared layout for settings pages. Persistence stays with each existing settings owner. */
import React, { useId } from 'react';
import { Icon } from './ui';

export function SettingsGroup({ id, title, description, icon, badge, className, children }: {
  id?: string;
  title: string;
  description?: React.ReactNode;
  icon?: string;
  badge?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const titleId = useId();
  return (
    <section id={id} className={`settings-group${className ? ` ${className}` : ''}`} aria-labelledby={titleId}>
      <div className="settings-group-heading">
        {icon && <span className="settings-group-icon"><Icon name={icon} size={18} /></span>}
        <div className="settings-group-heading-copy">
          <div className="settings-group-title-row">
            <h3 id={titleId}>{title}</h3>
            {badge}
          </div>
          {description && <p>{description}</p>}
        </div>
      </div>
      <div className="settings-group-content">{children}</div>
    </section>
  );
}

export function SettingsNote({ children }: { children: React.ReactNode }) {
  return <div className="settings-note"><Icon name="info" size={16} /><div>{children}</div></div>;
}
