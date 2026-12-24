import {useEffect, useState} from 'react';
import {NockchainGrpcService, GrpcError} from '../services/grpc';

interface PeerStat {
  peerId: string;
  protocolGeneration: number;
  requestCount: number | string;
  bytesSent: number | string;
  bytesReceived: number | string;
  averageRoundTripMs: number;
  averageBatchSize: number;
  failureCount: number | string;
  timeoutCount: number | string;
  blocksReceived: number | string;
  averageBlockPropagationMs: number;
  connectionDurationSeconds: number | string;
}

interface PeerStatsData {
  collectedAtUnixMs: number | string;
  peersList?: PeerStat[];
}

const generationLabel = (value: number): string => {
  if (value === 1) return 'gen1';
  if (value === 2) return 'gen2';
  return 'unspecified';
};

const formatNumber = (value: number | string): string =>
  Number(value).toLocaleString();

const formatBytes = (value: number | string): string => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1024) return `${formatNumber(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
};

const formatDuration = (seconds: number | string): string => {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 60) return `${Math.max(0, n)}s`;
  if (n < 3600) return `${(n / 60).toFixed(1)}m`;
  return `${(n / 3600).toFixed(1)}h`;
};

const shortPeer = (peerId: string): string =>
  peerId.length <= 16 ? peerId : `…${peerId.slice(-12)}`;

const PeerStats: React.FC = () => {
  const [stats, setStats] = useState<PeerStatsData | null>(null);
  const [error, setError] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const fetchStats = async () => {
    setLoading(true);
    setError('');

    try {
      const response = await NockchainGrpcService.getPeerStats();
      const next = response.stats ?? response.result?.stats;
      if (next) {
        setStats(next);
      } else if (response.error ?? response.result?.error) {
        const err = response.error ?? response.result.error;
        setError(err.message || 'Peer stats request failed');
      }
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

  useEffect(() => {
    void fetchStats();
    const interval = setInterval(() => {
      void fetchStats();
    }, 30000);
    return () => clearInterval(interval);
  }, []);

  const peers = stats?.peersList ?? [];
  const collectedAt = Number(stats?.collectedAtUnixMs ?? 0);

  return (
    <div>
      <div className="service-section">
        <h2>Peer Stats</h2>
        <p>
          Connected peers with request-response generation, traffic, and failure
          counts.
        </p>

        <button
          className="btn"
          onClick={() => {
            void fetchStats();
          }}
          disabled={loading}
          style={{marginBottom: '2rem'}}
        >
          {loading ? 'Refreshing...' : 'Refresh Peers'}
        </button>

        {error && (
          <div className="response-section error-response">
            <h3>Error</h3>
            <pre>{error}</pre>
          </div>
        )}

        {stats && (
          <>
            <div className="metrics-grid">
              <div className="metric-card">
                <h3>Connected Peers</h3>
                <div className="metric-value">{formatNumber(peers.length)}</div>
                <div className="metric-description">Reported by GetPeerStats</div>
              </div>
              <div className="metric-card">
                <h3>Collected</h3>
                <div className="metric-value">
                  {collectedAt > 0
                    ? new Date(collectedAt).toLocaleTimeString()
                    : '—'}
                </div>
                <div className="metric-description">
                  {collectedAt > 0
                    ? new Date(collectedAt).toLocaleString()
                    : 'No collection timestamp'}
                </div>
              </div>
            </div>

            {peers.length === 0 ? (
              <div className="loading">No connected peers reported</div>
            ) : (
              <div className="peer-table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Peer</th>
                      <th>Protocol</th>
                      <th>Requests</th>
                      <th>Sent</th>
                      <th>Received</th>
                      <th>RTT</th>
                      <th>Failures</th>
                      <th>Timeouts</th>
                      <th>Blocks</th>
                      <th>Connected</th>
                    </tr>
                  </thead>
                  <tbody>
                    {peers.map(peer => (
                      <tr key={peer.peerId}>
                        <td title={peer.peerId}>{shortPeer(peer.peerId)}</td>
                        <td>{generationLabel(peer.protocolGeneration)}</td>
                        <td>{formatNumber(peer.requestCount)}</td>
                        <td>{formatBytes(peer.bytesSent)}</td>
                        <td>{formatBytes(peer.bytesReceived)}</td>
                        <td>{peer.averageRoundTripMs.toFixed(1)}ms</td>
                        <td>{formatNumber(peer.failureCount)}</td>
                        <td>{formatNumber(peer.timeoutCount)}</td>
                        <td>{formatNumber(peer.blocksReceived)}</td>
                        <td>{formatDuration(peer.connectionDurationSeconds)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}

        {!stats && !loading && !error && (
          <div className="loading">No peer stats available</div>
        )}
      </div>
    </div>
  );
};

export default PeerStats;
