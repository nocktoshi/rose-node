import {useEffect, useState} from 'react';
import {NockchainGrpcService, GrpcError} from '../services/grpc';

interface BlockEntry {
  blockId: unknown;
  height: number;
  parent: unknown;
  timestamp: number;
  txIds?: unknown[];
  txIdsList?: unknown[];
}

const shortId = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const hash = value as {
      hash?: string;
      belt1?: {value?: string | number};
      belt_1?: {value?: string | number};
    };
    if (hash.hash) return hash.hash;
    const belt = hash.belt1?.value ?? hash.belt_1?.value;
    if (belt !== undefined) return String(belt);
    return JSON.stringify(value);
  }
  return String(value ?? '');
};

const formatTimestamp = (value: unknown): string => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return String(value ?? '');
  const ms = n > 1e12 ? n : n * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
};

const summarizeJam = (value: unknown) => {
  if (typeof value !== 'string') return value;
  return {
    encoding: 'base64',
    length: value.length,
    preview: value.length > 48 ? `${value.slice(0, 48)}…` : value,
  };
};

const summarizeBlockProof = (response: any) => {
  const proof = response?.proof ?? response?.result?.proof;
  if (!proof) return response;
  const summarized = {
    ...proof,
    blockJam: summarizeJam(proof.blockJam ?? proof.block_jam),
    proofJam: summarizeJam(proof.proofJam ?? proof.proof_jam),
  };
  if (response.proof) return {...response, proof: summarized};
  return {...response, result: {...response.result, proof: summarized}};
};

const BlockExplorer: React.FC = () => {
  const [blocks, setBlocks] = useState<BlockEntry[]>([]);
  const [currentHeight, setCurrentHeight] = useState<number>(0);
  const [blockHeight, setBlockHeight] = useState('');
  const [blockId, setBlockId] = useState('');
  const [txId, setTxId] = useState('');
  const [response, setResponse] = useState<any>(null);
  const [error, setError] = useState<string>('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    void handleGetBlocks();
  }, []);

  const handleGetBlocks = async () => {
    setLoading(true);
    setError('');
    setResponse(null);

    try {
      const next = await NockchainGrpcService.getBlocks();
      const data = next.blocks ?? next.result?.blocks;
      if (data) {
        setBlocks(data.blocksList || []);
        setCurrentHeight(Number(data.currentHeight) || 0);
      } else if (next.error ?? next.result?.error) {
        const err = next.error ?? next.result.error;
        setError(err.message || 'GetBlocks failed');
      }
      setResponse(next);
    } catch (err) {
      if (err instanceof GrpcError) {
        setError(`gRPC Error: ${err.message}`);
      } else {
        setError(`Error: ${err}`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGetBlockDetails = async () => {
    const selector = blockHeight.trim() || blockId.trim();
    if (!selector) {
      setError('Please enter either a block height or block ID');
      return;
    }

    setLoading(true);
    setError('');
    setResponse(null);

    try {
      const request: {height?: number; blockId?: string} = {};
      if (blockHeight.trim()) {
        request.height = parseInt(blockHeight.trim(), 10);
      } else {
        request.blockId = blockId.trim();
      }

      const next = await NockchainGrpcService.getBlockDetails(request);
      setResponse(next);
    } catch (err) {
      if (err instanceof GrpcError) {
        setError(`gRPC Error: ${err.message}`);
      } else {
        setError(`Error: ${err}`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGetBlockProof = async () => {
    const selector = blockHeight.trim() || blockId.trim();
    if (!selector) {
      setError('Please enter either a block height or block ID');
      return;
    }

    setLoading(true);
    setError('');
    setResponse(null);

    try {
      const request: {height?: number; blockId?: string} = {};
      if (blockHeight.trim()) {
        request.height = parseInt(blockHeight.trim(), 10);
      } else {
        request.blockId = blockId.trim();
      }

      const next = await NockchainGrpcService.getBlockProof(request);
      setResponse(summarizeBlockProof(next));
    } catch (err) {
      if (err instanceof GrpcError) {
        setError(`gRPC Error: ${err.message}`);
      } else {
        setError(`Error: ${err}`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGetTransactionBlock = async () => {
    if (!txId.trim()) {
      setError('Please enter a transaction ID');
      return;
    }

    setLoading(true);
    setError('');
    setResponse(null);

    try {
      const next = await NockchainGrpcService.getTransactionBlock({
        txId: txId.trim(),
      });
      setResponse(next);
    } catch (err) {
      if (err instanceof GrpcError) {
        setError(`gRPC Error: ${err.message}`);
      } else {
        setError(`Error: ${err}`);
      }
    } finally {
      setLoading(false);
    }
  };

  const handleGetTransactionDetails = async () => {
    if (!txId.trim()) {
      setError('Please enter a transaction ID');
      return;
    }

    setLoading(true);
    setError('');
    setResponse(null);

    try {
      const next = await NockchainGrpcService.getTransactionDetails({
        txId: txId.trim(),
      });
      setResponse(next);
    } catch (err) {
      if (err instanceof GrpcError) {
        setError(`gRPC Error: ${err.message}`);
      } else {
        setError(`Error: ${err}`);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div>
      <div className="service-section">
        <h2>Block Explorer</h2>
        <p>
          Explore blocks, transactions, and blockchain data. Get Block Proof
          returns the stored jam and proof so a client can verify the block
          itself.
        </p>

        <div className="request-form">
          <h3>Recent Blocks</h3>
          <button className="btn" onClick={handleGetBlocks} disabled={loading}>
            Refresh Blocks
          </button>

          {blocks.length > 0 && (
            <div style={{marginTop: '1rem'}}>
              <p>
                <strong>Current Height:</strong> {currentHeight}
              </p>
              <table className="data-table">
                <thead>
                  <tr>
                    <th>Height</th>
                    <th>Block ID</th>
                    <th>Timestamp</th>
                    <th>Transactions</th>
                  </tr>
                </thead>
                <tbody>
                  {blocks.slice(0, 10).map((block, index) => (
                    <tr key={index}>
                      <td>{block.height}</td>
                      <td style={{fontFamily: 'monospace', fontSize: '0.9em'}}>
                        {shortId(block.blockId).substring(0, 16)}...
                      </td>
                      <td>{formatTimestamp(block.timestamp)}</td>
                      <td>{(block.txIdsList ?? block.txIds ?? []).length}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="request-form">
          <h3>Get Block Details</h3>
          <div className="form-group">
            <label htmlFor="blockHeight">Block Height</label>
            <input
              id="blockHeight"
              type="number"
              value={blockHeight}
              onChange={e => setBlockHeight(e.target.value)}
              placeholder="Enter block height..."
            />
          </div>
          <div style={{margin: '1rem 0', textAlign: 'center', color: '#666'}}>
            OR
          </div>
          <div className="form-group">
            <label htmlFor="blockId">Block ID</label>
            <input
              id="blockId"
              type="text"
              value={blockId}
              onChange={e => setBlockId(e.target.value)}
              placeholder="Enter block ID..."
            />
          </div>
          <div style={{display: 'flex', gap: '1rem', flexWrap: 'wrap'}}>
            <button
              className="btn"
              onClick={handleGetBlockDetails}
              disabled={loading}
            >
              Get Block Details
            </button>
            <button
              className="btn"
              onClick={handleGetBlockProof}
              disabled={loading}
            >
              Get Block Proof
            </button>
          </div>
        </div>

        <div className="request-form">
          <h3>Transaction Queries</h3>
          <div className="form-group">
            <label htmlFor="txId">Transaction ID</label>
            <input
              id="txId"
              type="text"
              value={txId}
              onChange={e => setTxId(e.target.value)}
              placeholder="Enter transaction ID..."
            />
          </div>

          <div style={{display: 'flex', gap: '1rem', flexWrap: 'wrap'}}>
            <button
              className="btn"
              onClick={handleGetTransactionBlock}
              disabled={loading}
            >
              Get Transaction Block
            </button>
            <button
              className="btn"
              onClick={handleGetTransactionDetails}
              disabled={loading}
            >
              Get Transaction Details
            </button>
          </div>
        </div>
      </div>

      {loading && <div className="loading">Loading...</div>}

      {error && (
        <div className="response-section error-response">
          <h3>Error</h3>
          <pre>{error}</pre>
        </div>
      )}

      {response && (
        <div className="response-section">
          <h3>Response</h3>
          <pre className="json-response">{JSON.stringify(response, null, 2)}</pre>
        </div>
      )}
    </div>
  );
};

export default BlockExplorer;
