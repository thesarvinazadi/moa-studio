import { createRoot } from 'react-dom/client';
import { IconContext } from '@phosphor-icons/react';
import { ReactFlowProvider } from '@xyflow/react';
import { App } from './App.js';
import './style.css';

createRoot(document.getElementById('root')!).render(
  <IconContext.Provider value={{ size: 18, weight: 'regular' }}><ReactFlowProvider><App /></ReactFlowProvider></IconContext.Provider>,
);
