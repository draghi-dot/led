import { useState } from 'react'
import MatrixDraw from './MatrixDraw'
import ShooterGame from './ShooterGame'
import MusicalChairs from './MusicalChairs'
import './App.css'

const MODES = [
  { id: 'draw',    label: '🎨 Draw' },
  { id: 'shooter', label: '🔫 Shooter' },
  { id: 'chairs',  label: '🪑 Musical Chairs' },
]

export default function App() {
  const [mode, setMode] = useState('shooter')

  return (
    <div className="app">
      <div className="mode-bar">
        {MODES.map(m => (
          <button
            key={m.id}
            className={`mode-btn ${mode === m.id ? 'active' : ''}`}
            onClick={() => setMode(m.id)}
          >
            {m.label}
          </button>
        ))}
      </div>

      {mode === 'draw'    && <MatrixDraw />}
      {mode === 'shooter' && <ShooterGame />}
      {mode === 'chairs'  && <MusicalChairs />}
    </div>
  )
}
