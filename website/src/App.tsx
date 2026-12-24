import './App.css';
import {BrowserRouter as Router, Routes, Route} from 'react-router-dom';
import Nav from './components/Nav';
import WalletService from './components/WalletService';
import BlockExplorer from './components/BlockExplorer';
import MetricsDashboard from './components/MetricsDashboard';
import RpcExamples from './components/RpcExamples';
import {RPC_URL} from './rpc';

function App() {
  return (
    <Router>
      <div className="App">
        <header className="App-header">
          <h1>Nockchain gRPC Explorer</h1>
          <p>Explore and interact with the Nockchain blockchain API</p>
          <p className="rpc-banner">
            Public RPC server:{' '}
            <a href={RPC_URL}>
              <code>{RPC_URL}</code>
            </a>
          </p>
        </header>

        <Nav />

        <main className="main-content">
          <Routes>
            <Route path="/" element={<WalletService />} />
            <Route path="/wallet" element={<WalletService />} />
            <Route path="/blocks" element={<BlockExplorer />} />
            <Route path="/metrics" element={<MetricsDashboard />} />
            <Route path="/rpc" element={<RpcExamples />} />
          </Routes>
        </main>

        <footer className="App-footer">
          <p>
            Connected to: <code>{RPC_URL}</code>
          </p>
        </footer>
      </div>
    </Router>
  );
}

export default App;
