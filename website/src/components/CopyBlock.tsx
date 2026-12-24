import React, {useState} from 'react';

interface CopyBlockProps {
  readonly label: string;
  readonly code: string;
}

const CopyBlock: React.FC<CopyBlockProps> = ({label, code}) => {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="copy-block">
      <div className="copy-block-header">
        <span>{label}</span>
        <button className="btn btn-small" type="button" onClick={copy}>
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <pre>{code}</pre>
    </div>
  );
};

export default CopyBlock;
