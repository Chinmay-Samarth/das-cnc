export default function PageHeader({ eyebrow, title, subtitle, actions, media }) {
  return (
    <header className="mes-page-header">
      {media ? <div className="mes-page-header-media">{media}</div> : null}
      <div className="mes-page-header-text">
        {eyebrow ? <p className="mes-eyebrow">{eyebrow}</p> : null}
        <h1 className="mes-page-title">{title}</h1>
        {subtitle ? <p className="mes-page-subtitle">{subtitle}</p> : null}
      </div>
      {actions ? <div className="mes-page-actions">{actions}</div> : null}
    </header>
  );
}
