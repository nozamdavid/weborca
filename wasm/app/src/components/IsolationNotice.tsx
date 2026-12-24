import React from 'react';
import { useTranslation } from "../i18n";

export const IsolationNotice: React.FC = () => {
    const { t } = useTranslation();
  return (
    <div
      id="isolation-blocking-overlay"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        width: '100vw',
        height: '100vh',
        backgroundColor: '#111827',
        color: '#f9fafb',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 99999,
        padding: '24px',
        textAlign: 'center'
      }}
    >
      <div
        style={{
          maxWidth: '540px',
          background: '#1f2937',
          border: '1px solid #ef4444',
          borderRadius: '8px',
          padding: '32px',
          boxShadow: '0 20px 25px -5px rgba(0, 0, 0, 0.5)'
        }}
      >
        <h1 style={{ fontSize: '1.375rem', fontWeight: 'bold', color: '#f87171', marginBottom: '16px' }}>
          {t("WebOrca cannot start on this page")}</h1>
        <p style={{ fontSize: '0.875rem', lineHeight: '1.6', color: '#d1d5db', marginBottom: '20px' }}>
          {t("The browser did not turn on the protection that the slicing engine needs. Reload the page. If that does not help, update your browser or try another one.")}</p>
        <button type="button" className="ds-btn ds-btn--primary" onClick={() => location.reload()}>{t("Reload")}</button>
        <p style={{ fontSize: '0.75rem', lineHeight: '1.6', color: '#9ca3af', marginTop: '24px' }}>
          {t("If you run this server: WebOrca needs HTTPS (or localhost) and the headers Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp or credentialless.")}</p>
      </div>
    </div>
  );
};
