import { useState, useEffect, useRef, useSyncExternalStore } from 'react'
import { RpcStub } from 'capnweb'
import { PublicApi, AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { setReportedUserId } from './errorReporting'
import { nativeApp } from './features/native-app/nativeApp'
import { NativeConnectSession } from './features/native-app/connectSession'
import { useRpcContext } from './RpcContext'
import { browserPushSupport, disableBrowserPush } from './features/notifications/browserPush'
import { forgetModelSelection } from './modelSelection'
import { disconnectNativeNotificationEnrollment } from './features/notifications/nativeNotificationEnrollment'

const CF_ACCESS_MODE = import.meta.env.VITE_CF_ACCESS_MODE === 'true'

interface AuthState {
  token: string | null
  authenticatedApi: RpcStub<AuthenticatedApi> | null
  isLoading: boolean
  error: string | null
}

export { CF_ACCESS_MODE }

const noChange = () => () => {}

export function useAuth(publicApi?: RpcStub<PublicApi>) {
  const rpcContext = useRpcContext()
  const owner = rpcContext?.mode === 'cybernest' ? rpcContext.owner : null
  const cybernestSnapshot = useSyncExternalStore(
    owner?.subscribe ?? noChange,
    owner?.getSnapshot ?? (() => null),
    owner?.getSnapshot ?? (() => null),
  )
  const nativeApi = publicApi ?? (rpcContext?.mode === 'native' ? rpcContext.stub : undefined)
  const [nativeConnectSession] = useState(() => new NativeConnectSession())
  const [authState, setAuthState] = useState<AuthState>({
    token: null,
    authenticatedApi: null,
    isLoading: true,
    error: null
  })

  // Track current authenticated API stub for cleanup on unmount.
  // State closures go stale in cleanup functions, so we use a ref.
  const authenticatedApiRef = useRef<RpcStub<AuthenticatedApi> | null>(null)
  authenticatedApiRef.current = authState.authenticatedApi

  /**
   * Names the signed-in user on error reports, for as long as this stub is the current one.
   *
   * Keyed on the stub rather than called from each authenticate path, so it covers however the
   * session was established — stored token, inline login, or CF Access. This is why the claim lives
   * in the hook and not in `AuthProvider`: the public blueprint page renders outside that provider
   * and logs in inline, so reports from the rest of its session would otherwise name nobody.
   *
   * `whoami` is pipelined rather than awaited, so its answer can outlive the session that asked.
   * The cleanup drops it when the stub is replaced or cleared, which is what stops a logout or a
   * newer login from being overwritten by the previous user. Disposal would not be enough on its
   * own: capnweb does not guarantee that disposing a stub rejects calls already in flight.
   *
   * Nothing is cleared here. Cleanup also runs on unmount, and two instances of this hook can be
   * mounted at once — the blueprint page runs its own inside the root's — so an inner one going
   * away must not blank an identity the outer still holds. `logout` is the only thing that clears.
   */
  useEffect(() => {
    const authenticatedApi = owner ? cybernestSnapshot?.authenticatedApi ?? null : authState.authenticatedApi
    if (!authenticatedApi) return
    let cancelled = false
    const identity = authenticatedApi.whoami()
    const untrack = owner ? () => {} : nativeConnectSession.track(authenticatedApi, identity)
    identity.then((info) => {
      // Only a real user account names a person: for a gadget author `id` is its owner's id.
      if (!cancelled && info.type === 'user') setReportedUserId(info.id)
    }).catch(() => {})
    return () => { cancelled = true; untrack() }
  }, [authState.authenticatedApi, cybernestSnapshot, nativeConnectSession, owner])

  useEffect(() => {
    if (owner || !nativeApi) return
    if (CF_ACCESS_MODE) {
      authenticateWithCfAccess()
    } else {
      const storedToken = localStorage.getItem('authToken')
      if (storedToken) {
        authenticateWithToken(storedToken)
      } else {
        setAuthState(prev => ({ ...prev, isLoading: false }))
      }
    }
    return () => {
      // The authenticateWithXxx functions also dispose the old stub via their setAuthState
      // updater, so this may double-dispose on reconnect. That's fine — dispose is idempotent.
      authenticatedApiRef.current?.[Symbol.dispose]()
    }
  }, [nativeApi, owner])

  const authenticateWithCfAccess = () => {
    setAuthState(prev => {
      if (prev.authenticatedApi) {
        prev.authenticatedApi[Symbol.dispose]()
      }
      return { ...prev, authenticatedApi: null, isLoading: true, error: null }
    })

    // Use promise pipelining - no need to await. The CF Access JWT is already attached
    // to the request by the browser (injected by the Access service worker/cookie), so
    // the server validates it and returns an authenticated stub immediately.
    if (!nativeApi) return
    const authenticatedApi = nativeApi.authenticateFromCfAccess()
    setAuthState({
      token: null,
      authenticatedApi,
      isLoading: false,
      error: null
    })
  }

  const authenticateWithToken = (token: string) => {
    setAuthState(prev => {
      // Dispose the previous authenticated API stub if it exists
      if (prev.authenticatedApi) {
        prev.authenticatedApi[Symbol.dispose]()
      }
      return {
        ...prev,
        authenticatedApi: null, // Clear the disposed stub
        isLoading: true,
        error: null
      }
    })

    // Use promise pipelining - we can use the returned promise as a stub immediately
    // without awaiting. Authentication errors will be handled when the stub is actually used.
    if (!nativeApi) return
    const authenticatedApi = nativeApi.authenticate(token)
    setAuthState({
      token,
      authenticatedApi,
      isLoading: false,
      error: null
    })
  }

  const login = (token: string) => {
    if (owner) return
    authenticateWithToken(token)
  }

  const logout = () => {
    setReportedUserId(undefined)

    if (owner) {
      forgetModelSelection()
      owner.stop()
      localStorage.removeItem('authToken')
      const form = document.createElement('form')
      form.method = 'post'
      form.action = '/auth/logout'
      form.hidden = true
      document.body.append(form)
      form.submit()
      return
    }

    try {
      disconnectNativeNotificationEnrollment()
      nativeApp()?.sessionEnded?.()
    } catch (error) {
      console.error('Failed to disconnect native notifications:', error)
    }
    setReportedUserId(undefined)
    // On a shared computer, signing out is how the user stops this browser showing their chats.
    const releasePush = browserPushSupport() === 'supported'
      ? disableBrowserPush().catch(error =>
          console.error('Failed to stop browser notifications:', error))
      : Promise.resolve()

    setAuthState(prev => {
      prev.authenticatedApi?.[Symbol.dispose]()
      return {
        token: null,
        authenticatedApi: null,
        isLoading: false,
        error: null
      }
    })
    localStorage.removeItem('authToken')
    forgetModelSelection()

    if (CF_ACCESS_MODE) {
      void releasePush.then(() => window.location.assign('/cdn-cgi/access/logout'))
      return
    }
  }

  const effectiveAuthState = owner ? {
    token: null,
    authenticatedApi: cybernestSnapshot?.authenticatedApi ?? null,
    isLoading: cybernestSnapshot?.status === 'connecting',
    error: null,
  } : authState

  return {
    ...effectiveAuthState,
    login,
    logout,
    isAuthenticated: !!effectiveAuthState.authenticatedApi,
  }
}
