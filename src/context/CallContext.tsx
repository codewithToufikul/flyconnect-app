import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
} from 'react';
import { useSocket } from './SocketContext';
import { useProfile } from './ProfileContext';
import { navigate } from '../navigation/RootNavigation';
import CallKeepService from '../services/CallKeepService';
import NotificationService from '../services/NotificationService';
import { Platform, AppState, AppStateStatus } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { pendingCallActions, clearPendingCallActions } from '../services/CallActions';
import AgoraService from '../services/AgoraService';

const generateUUID = () => {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

interface CallUser {
  id: string;
  name: string;
  profileImage?: string;
}

interface CallSession {
  callUUID?: string;
  callId: string;
  channelName: string;
  caller: CallUser;
  receiver: CallUser;
  type: 'audio' | 'video';
  status: 'IDLE' | 'INCOMING' | 'OUTGOING' | 'ACTIVE';
}

interface CallContextType {
  callSession: CallSession | null;
  initiateCall: (receiverId: string, type: 'audio' | 'video', name: string, image?: string) => void;
  acceptCall: () => void;
  declineCall: () => void;
  cancelCall: () => void;
  endCall: () => void;
  isAudioActivated: boolean;
  isMinimized: boolean;
  setIsMinimized: (minimized: boolean) => void;
}

const CallContext = createContext<CallContextType | undefined>(undefined);

export const CallProvider: React.FC<{ children: React.ReactNode }> = ({
  children,
}) => {
  const [callSession, setCallSession] = useState<CallSession | null>(null);
  const [isAudioActivated, setIsAudioActivated] = useState(false);
  const [isMinimized, setIsMinimized] = useState(false);
  
  // Auto reset minimized state when call ends
  useEffect(() => {
    if (!callSession) {
      setIsMinimized(false);
    }
  }, [callSession]);
  const { socket } = useSocket();
  const { user } = useProfile();
  const isProcessingActions = useRef(false);
  const activeCallIdRef = useRef<string | null>(null);
  const activeCallUUIDRef = useRef<string | null>(null);
  const acceptedCallIds = useRef<Set<string>>(new Set()); // Guard against double signaling
  const pendingAcceptRef = useRef(false); // Guard against early CallKeep answer
  const lastTerminationTime = useRef<number>(0);
  const displayedCallIds = useRef<Set<string>>(new Set()); // Deduplicate native UI display

  const currentUserId = (user as any)?._id || (user as any)?.id;

  const processPendingActions = useCallback(async () => {
    // We need socket and user to proceed with session set, 
    // because session depends on currentUserId and server communication.
    if (!socket || !currentUserId || !user || isProcessingActions.current) return;

    isProcessingActions.current = true;

    // 🔥 PROTECTION: If a call is already active or outgoing, DON'T let background 
    // actions/notifs overwrite it and reset the UI.
    if (callSession && (callSession.status === 'ACTIVE' || callSession.status === 'OUTGOING')) {
      console.log('🛡️ [CallContext] Active session protected from background action overwrite.');
      // Still clear the storage to avoid future triggers
      await AsyncStorage.removeItem('@pending_call_action').catch(() => { });
      await AsyncStorage.removeItem('@pending_call_data').catch(() => { });
      isProcessingActions.current = false;
      return;
    }

    console.log('🔍 [CallContext] Reading pending actions from storage...');

    try {
      const storedActionStr = await AsyncStorage.getItem('@pending_call_action');
      const storedDataStr = await AsyncStorage.getItem('@pending_call_data');
      // 🔥 KEY FIX: Check if this call was cancelled before we process it
      const cancelledCallId = await AsyncStorage.getItem('@call_cancelled_id');

      let finalActionData = null;

      if (storedActionStr) {
        const parsed = JSON.parse(storedActionStr);
        // Guard: if this call was cancelled in background, skip it
        if (cancelledCallId && cancelledCallId === parsed.callId) {
          console.log(`🛡️ [CallContext] Skipping recovered action for CANCELLED call: ${parsed.callId}`);
          await AsyncStorage.multiRemove(['@pending_call_action', '@pending_call_data', '@call_cancelled_id']);
        } else {
          finalActionData = parsed;
          console.log('🎁 [CallContext] PERSISTED ACTION FOUND:', finalActionData.action);
          await AsyncStorage.removeItem('@pending_call_action');
          await AsyncStorage.removeItem('@pending_call_data');
        }
      } else if (storedDataStr) {
        const data = JSON.parse(storedDataStr);
        // Guard: if this call was cancelled in background, discard it
        if (cancelledCallId && cancelledCallId === data.callId) {
          console.log(`🛡️ [CallContext] Discarding pending call data for CANCELLED call: ${data.callId}`);
          await AsyncStorage.multiRemove(['@pending_call_data', '@call_cancelled_id']);
        } else {
          // Check if reasonably fresh (under 60 seconds for cold boot)
          const age = Date.now() - (data.timestamp || 0);
          if (age < 60000) {
            console.log('🎁 [CallContext] PERSISTED DATA FOUND (fresh):', data.callId);
            finalActionData = { action: 'tapped', ...data };
          } else {
            console.log('🗑️ [CallContext] PERSISTED DATA DISCARDED (too old):', age, 'ms');
          }
          await AsyncStorage.removeItem('@pending_call_data');
        }
      }

      if (finalActionData) {
        const { action, callId, callerName, callerId, callUUID, callType } = finalActionData;
        console.log(`🚀 [CallContext] Initiating recovered session for ${callId} (${action})`);

        if (action === 'answered') {
          console.log(`[DEBUG/Client] Recovery action is ANSWERED for callId: ${callId}`);
          setCallSession({
            callUUID: callUUID || undefined,
            callId,
            channelName: `call_${callId}`,
            caller: { id: callerId || 'unknown', name: callerName || 'Someone' },
            receiver: { id: currentUserId, name: user.name, profileImage: user.profileImage },
            type: callType || 'audio',
            status: 'ACTIVE'
          });
          setIsAudioActivated(true);

          if (socket.connected && !acceptedCallIds.current.has(callId)) {
            console.log(`[DEBUG/Client] Emitting accept for recovered session: ${callId}`);
            socket.emit('call:accept', { callId, callerId: callerId || 'unknown' });
            acceptedCallIds.current.add(callId);
          } else {
            console.log(`[DEBUG/Client] Skipping emission for recovered session. connected: ${socket.connected}, alreadyAccepted: ${acceptedCallIds.current.has(callId)}`);
          }
        } else if (action === 'tapped' || action === 'incoming') { 
          console.log(`[DEBUG/Client] Recovery action is TAPPED/INCOMING for callId: ${callId}`);
          setCallSession({
            callUUID: callUUID || undefined,
            callId,
            channelName: `call_${callId}`,
            caller: { id: callerId || 'unknown', name: callerName || 'Someone' },
            receiver: { id: currentUserId, name: user.name, profileImage: user.profileImage },
            type: callType || 'audio',
            status: 'INCOMING'
          });
        }

        // 🔥 PENDING ACCEPT HANDSHAKE: If user answered via CallKeep before session was ready,
        // fulfill that accept now that we have the data.
        if (pendingAcceptRef.current) {
          console.log('⚡ [CallContext] Fulfilling pending CallKeep accept...');
          pendingAcceptRef.current = false;
          // Use setTimeout to ensure state is set before calling accept
          setTimeout(() => acceptCallRef.current(), 100);
        }
      }
    } catch (e) {
      console.error('❌ [CallContext] Storage read error:', e);
    } finally {
      isProcessingActions.current = false;
    }

    // 2. Check Memory Store (For Background -> Foreground transitions while app process stayed alive)
    if (pendingCallActions.callId) {
      const { callId, callerName, callerId, callUUID, callType } = pendingCallActions;
      const action = pendingCallActions.answered ? 'answered' : pendingCallActions.tapped ? 'tapped' : pendingCallActions.declined ? 'declined' : null;

      // 🔥 REDUNDANCY CHECK: Skip if this call is already active to prevent double signal
      if (callSession && callSession.callId === callId && callSession.status === 'ACTIVE') {
        clearPendingCallActions();
        return;
      }

      if (pendingCallActions.answered) {
        setCallSession({
          callUUID: callUUID || undefined,
          callId: callId!,
          channelName: `call_${callId}`,
          caller: { id: callerId || 'unknown', name: callerName || 'Someone' },
          receiver: { id: currentUserId, name: user.name, profileImage: user.profileImage },
          type: callType || 'audio',
          status: 'ACTIVE'
        });
        setIsAudioActivated(true); // Must be true for background answers

        if (socket.connected && !acceptedCallIds.current.has(callId)) {
          console.log('🚀 [CallContext] Signalling accept for memory sync:', callId);
          socket.emit('call:accept', { callId: callId!, callerId: callerId || 'unknown' });
          acceptedCallIds.current.add(callId);
        }
      } else if (pendingCallActions.tapped) {
        setCallSession({
          callUUID: callUUID || undefined,
          callId: callId!,
          channelName: `call_${callId}`,
          caller: { id: callerId || 'unknown', name: callerName || 'Someone' },
          receiver: { id: currentUserId, name: user.name, profileImage: user.profileImage },
          type: callType || 'audio',
          status: 'INCOMING'
        });
      } else if (pendingCallActions.declined) {
        socket.emit('call:decline', {
          callId: callId!,
          callerId: callerId || 'unknown'
        });
      }
      clearPendingCallActions();
    }
  }, [socket, user, currentUserId]);

  // Process actions on AppState change (background -> foreground)
  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextAppState: AppStateStatus) => {
      if (nextAppState === 'active') {
        processPendingActions();
      }
    });

    // Also run on mount
    processPendingActions();

    return () => {
      subscription.remove();
    };
  }, [processPendingActions]);

  // Sync Ref with state
  useEffect(() => {
    activeCallIdRef.current = callSession?.callId || null;
    activeCallUUIDRef.current = callSession?.callUUID || null;
  }, [callSession?.callId, callSession?.callUUID]);

  // Handlers for Socket Events
  useEffect(() => {
    if (!socket || !user) return;

    // 1. Incoming Call
    socket.on('call:incoming', (data: any) => {
      const mappedCaller = {
        id: data.caller.id || data.caller._id,
        name: data.caller.name,
        profileImage: data.caller.profileImage
      };

      const callUUID = generateUUID();
      setIsAudioActivated(false);

      setCallSession({
        ...data,
        callUUID, // Add UUID for CallKeep
        caller: mappedCaller,
        receiver: {
          id: currentUserId,
          name: user.name,
          profileImage: user.profileImage
        },
        status: 'INCOMING',
      });

      // Show Native Call UI ONLY if app is in background and NOT already displayed
      if (AppState.currentState !== 'active') {
        if (!displayedCallIds.current.has(data.callId)) {
          console.log(`📱 [CallContext] Showing native CallKeep UI for ${data.callId}`);
          displayedCallIds.current.add(data.callId);
          CallKeepService.displayIncomingCall(
            callUUID,
            mappedCaller.name,
            mappedCaller.name
          );
        } else {
          console.log(`🛡️ [CallContext] Native UI already displayed for ${data.callId}, skipping duplicate.`);
        }
      } else {
        console.log('📱 [CallContext] App is active, skipping native CallKeep UI (In-app UI will handle it).');
      }

      // Emit ringing to server
      socket.emit('call:ringing', { callId: data.callId, callerId: mappedCaller.id });
    });

    // 2. Call Accepted (For Caller)
    socket.on('call:accepted', (data: { callId: string }) => {
      console.log('✅ [CallContext] Call accepted by receiver');
      if (!AgoraService.getConnectedAt()) {
        AgoraService.setConnectedAt(Date.now());
      }
      setCallSession(prev => prev ? { ...prev, status: 'ACTIVE' } : null);
    });

    // 3. Call Declined/Cancelled/Ended
    const handleCallEnd = async (data: { callId: string, reason?: string }) => {
      const now = Date.now();
      console.log(`[DEBUG/Client] Received ${data.reason || 'termination'} signal from socket for callId: ${data.callId}`);

      // 🔥 KEY FIX: Always clear storage for this callId to prevent stale session,
      // even if we don't have an active session yet (race condition: caller hung up
      // before receiver opened the app or before socket event arrived).
      try {
        const pendingStr = await AsyncStorage.getItem('@pending_call_data');
        if (pendingStr) {
          const pending = JSON.parse(pendingStr);
          if (pending.callId === data.callId) {
            console.log(`🧹 [CallContext] Clearing stale pending data for cancelled call: ${data.callId}`);
            await AsyncStorage.multiRemove(['@pending_call_data', '@pending_call_action']);
          }
        }
        // Also save a cancel marker in case app restarts before this runs
        await AsyncStorage.setItem('@call_cancelled_id', data.callId);
      } catch (storageErr) {
        console.warn('⚠️ [CallContext] Storage cleanup error:', storageErr);
      }

      // 🛡️ SECURITY: ONLY clear session if callId matches
      // Use Ref here to avoid stale closure issues.
      if (!activeCallIdRef.current || activeCallIdRef.current !== data.callId) {
        console.log(`🛡️ [CallContext] Termination for ${data.callId} - no matching active session (already cleaned storage). Active: ${activeCallIdRef.current || 'NULL'}.`);
        // Also clear notifications even if no active session
        NotificationService.getInstance().cancelAllCallNotifications();
        return;
      }

      // 🛡️ RE-RINGING GUARD: If we just had a termination, ignore duplicates for 2s
      if (now - lastTerminationTime.current < 2000) {
        console.log('[DEBUG/Client] Debouncing termination signal (too frequent).');
        return;
      }

      lastTerminationTime.current = now;
      console.log(`🛑 [CallContext] Call ended/declined: ${data.reason || 'Terminated'}`);
      const uuidToEnd = activeCallUUIDRef.current || callSession?.callUUID;
      if (uuidToEnd) {
        CallKeepService.endCall(uuidToEnd);
      }

      // Stop audio session
      try {
        const InCallManager = require('react-native-incall-manager').default;
        if (InCallManager && typeof InCallManager.stop === 'function') {
          InCallManager.stop();
        }
      } catch (e) {
        console.warn('⚠️ [CallContext] InCallManager stop failed:', e);
      }

      // Release Agora Engine
      AgoraService.leaveAndRelease();

      // Production fix: Clear lingering notifications
      NotificationService.getInstance().cancelAllCallNotifications();
      setIsAudioActivated(false);
      if (data.callId) {
        acceptedCallIds.current.delete(data.callId);
        displayedCallIds.current.delete(data.callId);
      }
      setCallSession(null);
    };

    socket.on('call:declined', handleCallEnd);
    socket.on('call:cancelled', handleCallEnd);
    socket.on('call:ended', handleCallEnd);

    // 4. Active Session Sync (On Reconnect)
    socket.on('call:active_session', (data: any) => {
      console.log('🔄 [CallContext] Re-syncing active call:', data.callId);
      const callerIdStr = data.callerId?._id || data.callerId?.id || data.callerId;
      const receiverIdStr = data.receiverId?._id || data.receiverId?.id || data.receiverId;
      const recId = callerIdStr === currentUserId ? receiverIdStr : currentUserId;

      const receiverData = data.receiverId?._id ? data.receiverId : { id: receiverIdStr, name: 'User' };

      setCallSession({
        callId: data.callId,
        channelName: data.channelName,
        caller: {
          id: callerIdStr,
          name: data.callerId?.name || 'User',
          profileImage: data.callerId?.profileImage
        },
        receiver: {
          id: receiverIdStr,
          name: receiverData.name || 'User',
          profileImage: receiverData.profileImage
        },
        type: data.type,
        status: 'ACTIVE',
      });
    });

    // 5. Call Request Sent (Confirmation to Caller)
    socket.on('call:request_sent', (data: { callId: string }) => {
      console.log('📡 [CallContext] Call request confirmed by server:', data.callId);
      setCallSession(prev => prev ? {
        ...prev,
        callId: data.callId,
        channelName: `call_${data.callId}`
      } : null);
    });

    // 6. Ringing
    socket.on('call:ringing', (data: { callId: string }) => {
      console.log('🔔 [CallContext] Peer phone is ringing:', data.callId);
    });

    return () => {
      socket.off('call:incoming');
      socket.off('call:accepted');
      socket.off('call:declined');
      socket.off('call:cancelled');
      socket.off('call:ended');
      socket.off('call:active_session');
      socket.off('call:request_sent');
      socket.off('call:ringing');
    };
  }, [socket, user, currentUserId]);

  // 📡 AUTO-SIGNAL SYNC: Ensure if we recovered a session while socket was offline,
  // we emit the accept event as soon as the socket connects.
  useEffect(() => {
    if (socket?.connected && callSession?.status === 'ACTIVE' && callSession.callId) {
      if (!acceptedCallIds.current.has(callSession.callId)) {
        console.log(`📡 [CallContext] Auto-syncing accept for active call: ${callSession.callId}`);
        socket.emit('call:accept', {
          callId: callSession.callId,
          callerId: callSession.caller.id
        });
        acceptedCallIds.current.add(callSession.callId);
      }
    }
  }, [socket?.connected, callSession?.status, callSession?.callId]);

  // Navigate when call state changes - Enhanced with retry for cold start
  useEffect(() => {
    let timeoutId: any;

    const tryNavigate = () => {
      if (!callSession?.status) return;

      console.log(`🧭 [CallContext] Attempting navigation for status: ${callSession.status}, isMinimized: ${isMinimized}`);

      if (callSession.status === 'INCOMING') {
        const success = navigate('IncomingCall', {});
        if (!success) {
          console.warn('⚠️ [CallContext] Navigation failed (not ready), retrying...');
          timeoutId = setTimeout(tryNavigate, 1000);
        }
      } else if (callSession.status === 'ACTIVE' || callSession.status === 'OUTGOING') {
        if (isMinimized) {
          console.log('🛡️ [CallContext] Call is minimized, skipping full screen navigation');
          return;
        }
        const success = navigate('ActiveCall', {});
        if (!success) {
          timeoutId = setTimeout(tryNavigate, 1000);
        }
      }
    };

    tryNavigate();

    return () => {
      if (timeoutId) clearTimeout(timeoutId);
    };
  }, [callSession?.status, isMinimized]);

  const initiateCall = useCallback((receiverId: string, type: 'audio' | 'video', name: string, image?: string) => {
    if (!socket) return;
    console.log(`📞 [CallContext] Initiating ${type} call to ${receiverId}`);
    socket.emit('call:request', { receiverId, type });

    const callUUID = generateUUID();
    setIsAudioActivated(false);

    setCallSession({
      callUUID,
      callId: 'loading',
      channelName: '',
      caller: {
        id: currentUserId,
        name: user?.name || '',
        profileImage: user?.profileImage
      },
      receiver: {
        id: receiverId,
        name: name,
        profileImage: image
      },
      type,
      status: 'OUTGOING'
    });

    // Notify CallKeep about outgoing call
    CallKeepService.startCall(callUUID, name, name);
  }, [socket, user, currentUserId]);

  const acceptCall = useCallback(() => {
    if (!socket || !callSession) {
      console.warn('⚠️ [CallContext] Cannot accept call: session not ready. Queuing accept...');
      pendingAcceptRef.current = true;
      return;
    }

    const { callId, caller } = callSession;

    if (callSession.status === 'ACTIVE' && acceptedCallIds.current.has(callId)) {
      console.log(`[DEBUG/Client] acceptCall called but already fully active for ${callId}. Skipping signal.`);
    } else {
      console.log(`[DEBUG/Client] Proceeding with call acceptance for ${callId}. Socket connected: ${socket.connected}`);

      // 1. Emit accept event immediately (Signal the server)
      if (!acceptedCallIds.current.has(callId)) {
        console.log(`[DEBUG/Client] Emitting call:accept for ${callId} to server.`);
        socket.emit('call:accept', {
          callId: callId,
          callerId: caller.id
        });
        acceptedCallIds.current.add(callId);
      } else {
        console.log(`[DEBUG/Client] call:accept already emitted for ${callId}. Skipping emission.`);
      }
    }

    // 2. Clear notifications
    try {
      NotificationService.getInstance().cancelAllCallNotifications();
    } catch (err) {
      console.warn('⚠️ [CallContext] Notification cleanup failed (non-critical):', err);
    }

    // 3. Update local state
    if (!AgoraService.getConnectedAt()) {
      AgoraService.setConnectedAt(Date.now());
    }
    setCallSession(prev => prev ? { ...prev, status: 'ACTIVE' } : null);

    // 4. 🔥 CRITICAL FOR iOS FOREGROUND: Since we bypassed CallKit UI, 
    // manual accept must activate audio immediately.
    setIsAudioActivated(true);

    // 5. Clear storage immediately to prevent re-processing on next foreground
    const cleanup = async () => {
      try {
        await AsyncStorage.multiRemove(['@pending_call_action', '@pending_call_data']);
        console.log('🧹 [CallContext] Atomic storage cleanup successful');
      } catch (e) {
        console.error('❌ [CallContext] Cleanup error:', e);
      }
    };
    cleanup();

    console.log(`✅ [CallContext] Accept event emitted for call ${callId}`);
  }, [socket, callSession]);

  const declineCall = useCallback(() => {
    if (!socket || !callSession) {
      console.log('[DEBUG/Client] declineCall called but socket or session is missing.');
      return;
    }

    console.log(`[DEBUG/Client] declineCall executed for callId: ${callSession.callId}`);
    // Clear notifications immediately
    NotificationService.getInstance().cancelAllCallNotifications();

    socket.emit('call:decline', {
      callId: callSession.callId,
      callerId: callSession.caller.id
    });
    if (callSession.callUUID) {
      CallKeepService.endCall(callSession.callUUID);
    }
    // Stop audio session
    try {
      const InCallManager = require('react-native-incall-manager').default;
      if (InCallManager && typeof InCallManager.stop === 'function') {
        InCallManager.stop();
      }
    } catch (e) {
      console.warn('⚠️ [CallContext] InCallManager stop failed:', e);
    }
    AgoraService.leaveAndRelease();
    setIsAudioActivated(false);
    setCallSession(null);
  }, [socket, callSession]);

  const cancelCall = useCallback(() => {
    if (!socket || !callSession) return;

    // Clear notifications immediately
    NotificationService.getInstance().cancelAllCallNotifications();

    socket.emit('call:cancel', {
      callId: callSession.callId,
      receiverId: callSession.receiver.id
    });
    if (callSession.callUUID) {
      CallKeepService.endCall(callSession.callUUID);
    }
    AgoraService.leaveAndRelease();
    setIsAudioActivated(false);
    setCallSession(null);
  }, [socket, callSession]);

  const endCall = useCallback(() => {
    if (!socket || !callSession) return;

    // Smart logic: If call wasn't active yet, treat as cancel/decline
    if (callSession.status === 'OUTGOING') {
      cancelCall();
      return;
    }
    if (callSession.status === 'INCOMING') {
      declineCall();
      return;
    }

    // Clear notifications immediately
    NotificationService.getInstance().cancelAllCallNotifications();

    const otherUserId = callSession.caller.id === currentUserId
      ? callSession.receiver.id
      : callSession.caller.id;

    socket.emit('call:end', {
      callId: callSession.callId,
      otherUserId
    });
    if (callSession.callUUID) {
      CallKeepService.endCall(callSession.callUUID);
    }
    // Stop audio session
    try {
      const InCallManager = require('react-native-incall-manager').default;
      if (InCallManager && typeof InCallManager.stop === 'function') {
        InCallManager.stop();
      }
    } catch (e) {
      console.warn('⚠️ [CallContext] InCallManager stop failed:', e);
    }

    AgoraService.leaveAndRelease();
    setIsAudioActivated(false);
    setCallSession(null);
  }, [socket, callSession, currentUserId, cancelCall, declineCall]);

  // Refs for current handlers to avoid re-running setup when accepted/ended
  const acceptCallRef = useRef(acceptCall);
  const endCallRef = useRef(endCall);

  useEffect(() => {
    acceptCallRef.current = acceptCall;
    endCallRef.current = endCall;
  }, [acceptCall, endCall]);

  // Initial CallKeep configuration (Setup ONCE)
  useEffect(() => {
    const initCallKeep = async () => {
      console.log('🛠️ [CallContext] Initializing CallKeep configuration...');
      await CallKeepService.setup({
        onAnswerCall: ({ callUUID }) => {
          console.log('📞 [CallKeep] Answered call callback triggered for:', callUUID);
          // 🛡️ PERSIST ANSWER STATE: Ensure if app is launching, it knows it was answered
          AsyncStorage.mergeItem('@pending_call_data', JSON.stringify({ action: 'answered' })).catch(() => { });
          acceptCallRef.current();
          CallKeepService.backToForeground();
        },
        onEndCall: ({ callUUID }) => {
          console.log(`🛑 [CallKeep] Ended call callback triggered for: ${callUUID}`);
          // 🛡️ STALE SIGNAL GUARD: If we are already active or in the middle of answering, 
          // ignore late CallKit termination calls that might come from duplicate UI windows.
          if (activeCallIdRef.current && (pendingAcceptRef.current || acceptedCallIds.current.size > 0)) {
            console.log('🛡️ [CallKeep] Ignoring stale endCall signal during active/answer phase.');
            return;
          }
          endCallRef.current();
        },
        onActivateAudioSession: () => {
          console.log('🔊 [CallKeep] Audio Session Activated');
          setIsAudioActivated(true);
        },
        onShowIncomingCallUi: () => {
          console.log('📱 [CallKeep] Show Incoming Call UI');
          CallKeepService.backToForeground();
          navigate('IncomingCall', {});
        },
      });
    };
    initCallKeep();
  }, []); // Run ONLY once on mount

  return (
    <CallContext.Provider value={{
      callSession,
      initiateCall,
      acceptCall,
      declineCall,
      cancelCall,
      endCall,
      isAudioActivated,
      isMinimized,
      setIsMinimized
    }}>
      {children}
    </CallContext.Provider>
  );
};

export const useCall = () => {
  const context = useContext(CallContext);
  if (!context) {
    throw new Error('useCall must be used within a CallProvider');
  }
  return context;
};
