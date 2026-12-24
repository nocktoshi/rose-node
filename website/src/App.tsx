import './App.css';
import {BrowserRouter as Router, Routes, Route} from 'react-router-dom';
import Nav from './components/Nav';
import WalletService from './components/WalletService';
import BlockExplorer from './components/BlockExplorer';
import MetricsDashboard from './components/MetricsDashboard';
import PeerStats from './components/PeerStats';
import RpcExamples from './components/RpcExamples';
import {RPC_URL, ROSE_NODE_IMAGE} from './rpc';

function App() {
  return (
    <Router>
      <div className="App">
        <header className="App-header">
          <h1>Nockchain RPC Explorer</h1>
          <p>Explore Nockchain blocks</p>
          <p className="rpc-banner">
            Public RPC server:{' '}
            <a href={RPC_URL}>
              <code>{RPC_URL}</code>
            </a>
          </p>
          <p className="rpc-banner">
            Run your own RPC with{' '}
            <a href={ROSE_NODE_IMAGE}>{ROSE_NODE_IMAGE}</a>
          </p>
        </header>

        <Nav />

        <main className="main-content">
          <Routes>
            <Route path="/" element={<RpcExamples />} />
            <Route path="/rpc" element={<RpcExamples />} />
            <Route path="/wallet" element={<WalletService />} />
            <Route path="/blocks" element={<BlockExplorer />} />
            <Route path="/metrics" element={<MetricsDashboard />} />
            <Route path="/peers" element={<PeerStats />} />
          </Routes>
        </main>

        <footer className="App-footer">
          <p>
            Connected to: <code>{RPC_URL}</code>
          </p>
          <p>
            Run your own RPC with{' '}
            <a href={ROSE_NODE_IMAGE}>{ROSE_NODE_IMAGE}</a>
          </p>
        </footer>
      </div>
    </Router>
  );
}

export default App;
