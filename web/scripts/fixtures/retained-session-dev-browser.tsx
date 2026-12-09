// Minimal mount for verifying the actual provider with the development API origin.
import React, { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { AppContext, RunTimeType } from '../../src/context/appContext'
import RetainedSessionProvider, {
  useRetainedSession
} from '../../src/context/retainedSessionContext'
import { apiBaseUrl } from '../../src/utils/apiBaseUrl'
import axios from 'axios'

axios.defaults.baseURL = apiBaseUrl
axios.defaults.withCredentials = true
const Controls = ({ setIdentity }: { setIdentity: (name: string) => void }) => {
  const session = useRetainedSession()
  return (
    <>
      <button onClick={() => void session.run('%put DEV_ORIGIN;\n', 'sas')}>
        Connect
      </button>
      <button onClick={() => setIdentity('')}>Logout</button>
      <button onClick={() => setIdentity('bob')}>Bob</button>
      <output>
        {String(session.active)}|{session.logText}
      </output>
      <button
        onClick={() => {
          axios.defaults.baseURL = (window as any).untrustedUrl
          void session.run('untrusted', 'sas')
        }}
      >
        Untrusted
      </button>
    </>
  )
}
const Fixture = () => {
  const [identity, setIdentity] = useState('alice')
  return (
    <AppContext.Provider
      value={
        {
          loggedIn: !!identity,
          username: identity,
          userId: identity,
          runTimes: [RunTimeType.SAS]
        } as any
      }
    >
      <RetainedSessionProvider>
        <Controls setIdentity={setIdentity} />
      </RetainedSessionProvider>
    </AppContext.Provider>
  )
}
createRoot(document.getElementById('root')!).render(<Fixture />)
