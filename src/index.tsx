import { render } from 'solid-js/web';
import './bridge/identityVault';
import './styles/tokens.css';
import './styles/win98-black.css';
import { App } from './App';

const root = document.getElementById('root');

if (!root) {
  throw new Error('NT98 mount failure: #root element missing in index.html');
}

render(() => <App />, root);
