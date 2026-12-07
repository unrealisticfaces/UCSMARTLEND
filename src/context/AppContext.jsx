import { createContext, useState, useContext, useEffect, useRef } from 'react';
import { auth, db } from '../firebase';
import { 
  signInWithEmailAndPassword, 
  createUserWithEmailAndPassword, 
  signOut, 
  onAuthStateChanged, 
  sendPasswordResetEmail, 
  updatePassword,
  EmailAuthProvider,
  reauthenticateWithCredential 
} from 'firebase/auth';
import { ref, onValue, set, update, remove, get } from 'firebase/database';

const AppContext = createContext();

const INACTIVITY_LIMIT_MS = 3 * 60 * 1000; // 3 minutes

export function AppProvider({ children }) {
  const [inventory, setInventory] = useState([]);
  const [transactions, setTransactions] = useState([]);
  const [usersList, setUsersList] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [genres, setGenres] = useState([]); 
  
  const [user, setUser] = useState(null); 
  const [isDarkMode, setIsDarkMode] = useState(false); 
  const [toast, setToast] = useState(null);
  
  const [confirmConfig, setConfirmConfig] = useState({ isOpen: false, title: '', message: '', onConfirm: null });
  
  const [isLoading, setIsLoading] = useState(false); 
  const [isAuthReady, setIsAuthReady] = useState(false); 
  
  const [hasAdmin, setHasAdmin] = useState(false);

  const isRegisteringRef = useRef(false);

  useEffect(() => {
    if (isDarkMode) document.documentElement.classList.add('dark');
    else document.documentElement.classList.remove('dark');
  }, [isDarkMode]);

  useEffect(() => {
    const checkAdmin = async () => {
      try {
        const snap = await get(ref(db, 'users'));
        if (snap.exists()) setHasAdmin(Object.values(snap.val()).some(u => u.role === 'admin'));
      } catch (e) { setHasAdmin(true); }
    };
    checkAdmin();
  }, []);

  // Automatic logout after 3 minutes of inactivity
  useEffect(() => {
    if (!user?.uid) return;

    let inactivityTimer;

    const handleInactivityLogout = async () => {
      await signOut(auth);
      setToast({
        message: 'You were automatically logged out due to 3 minutes of inactivity.',
        type: 'warning'
      });
      setTimeout(() => setToast(null), 5000);
    };

    const resetTimer = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(handleInactivityLogout, INACTIVITY_LIMIT_MS);
    };

    const activityEvents = ['mousemove', 'mousedown', 'keydown', 'scroll', 'touchstart', 'click'];
    activityEvents.forEach((event) => window.addEventListener(event, resetTimer, { passive: true }));

    resetTimer();

    return () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      activityEvents.forEach((event) => window.removeEventListener(event, resetTimer));
    };
  }, [user?.uid]);

  // Force fresh data sync when returning to the live tab
  useEffect(() => {
    const uid = user?.uid;
    if (!uid) return;

    const syncLiveData = async () => {
      if (document.visibilityState !== 'visible') return;
      try {
        const [invSnap, txSnap, usersSnap, notifSnap, genreSnap] = await Promise.all([
          get(ref(db, 'inventory')),
          get(ref(db, 'transactions')),
          get(ref(db, 'users')),
          get(ref(db, `notifications/${uid}`)),
          get(ref(db, 'genres'))
        ]);

        setInventory(invSnap.exists() ? Object.values(invSnap.val()) : []);
        setTransactions(txSnap.exists() ? Object.values(txSnap.val()).sort((a, b) => b.transaction_id.localeCompare(a.transaction_id)) : []);
        setGenres(genreSnap.exists() ? Object.values(genreSnap.val()) : []);
        setNotifications(notifSnap.exists() ? Object.values(notifSnap.val()).sort((a, b) => b.timestamp - a.timestamp) : []);

        if (usersSnap.exists()) {
          const usersArray = Object.entries(usersSnap.val()).map(([key, val]) => ({ uid: key, ...val }));
          setUsersList(usersArray);
          setHasAdmin(usersArray.some(u => u.role === 'admin'));
        }
      } catch (err) {
        console.error('Tab focus sync error:', err);
      }
    };

    window.addEventListener('focus', syncLiveData);
    document.addEventListener('visibilitychange', syncLiveData);

    return () => {
      window.removeEventListener('focus', syncLiveData);
      document.removeEventListener('visibilitychange', syncLiveData);
    };
  }, [user?.uid]);

  const sendNotification = async (targetUid, title, message, customId = null) => {
    if (!targetUid) return;
    try {
      const id = customId || `notif_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
      const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      await set(ref(db, `notifications/${targetUid}/${id}`), {
        id, title, message, time, read: false, timestamp: Date.now()
      });
    } catch (err) {
      console.error('Failed to send notification:', err);
    }
  };

  const notifyRole = async (targetRole, title, message) => {
    try {
      const snap = await get(ref(db, 'users'));
      if (snap.exists()) {
        const tasks = Object.entries(snap.val())
          .filter(([, u]) => u.role === targetRole)
          .map(([uid]) => sendNotification(uid, title, message));
        await Promise.all(tasks);
      }
    } catch (err) {
      console.error(`Failed to notify role ${targetRole}:`, err);
    }
  };

  // 1. Auth Listener: Single source of truth for user session
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (authUser) => {
      if (authUser) {
        if (isRegisteringRef.current) {
          setIsAuthReady(true);
          return;
        }

        try {
          const snap = await get(ref(db, `users/${authUser.uid}`));
          if (snap.exists()) {
            setUser({ uid: authUser.uid, ...snap.val() });
          } else {
            await signOut(auth);
            setUser(null);
          }
        } catch (err) {
          console.error('Auth profile fetch error:', err);
          setUser(null);
        }
      } else {
        setUser(null);
        setUsersList([]);
        setInventory([]);
        setTransactions([]);
        setNotifications([]);
        setGenres([]);
      }
      setIsAuthReady(true);
    });
    return () => unsubscribe();
  }, []);

  // 2. Real-Time Database Listeners: Attached cleanly whenever user.uid is active
  useEffect(() => {
    const uid = user?.uid;
    if (!uid) return;

    const unsubUser = onValue(
      ref(db, `users/${uid}`),
      (s) => { if (s.exists()) setUser({ uid, ...s.val() }); },
      (err) => console.error('User listener error:', err)
    );

    const unsubUsersList = onValue(
      ref(db, 'users'),
      (snap) => {
        if (snap.exists()) {
          const usersArray = [];
          snap.forEach((childSnap) => { usersArray.push({ uid: childSnap.key, ...childSnap.val() }); });
          setUsersList(usersArray);
          setHasAdmin(usersArray.some(u => u.role === 'admin'));
        } else {
          setUsersList([]);
          setHasAdmin(false);
        }
      },
      (err) => console.error('Users list listener error:', err)
    );

    const unsubInventory = onValue(
      ref(db, 'inventory'),
      (s) => setInventory(s.val() ? Object.values(s.val()) : []),
      (err) => console.error('Inventory listener error:', err)
    );

    const unsubTransactions = onValue(
      ref(db, 'transactions'),
      (s) => setTransactions(s.val() ? Object.values(s.val()).sort((a, b) => b.transaction_id.localeCompare(a.transaction_id)) : []),
      (err) => console.error('Transactions listener error:', err)
    );

    const unsubNotifications = onValue(
      ref(db, `notifications/${uid}`),
      (s) => {
        const notifs = s.val() ? Object.values(s.val()) : [];
        setNotifications(notifs.sort((a, b) => b.timestamp - a.timestamp));
      },
      (err) => console.error('Notifications listener error:', err)
    );

    const unsubGenres = onValue(
      ref(db, 'genres'),
      (s) => setGenres(s.val() ? Object.values(s.val()) : []),
      (err) => console.error('Genres listener error:', err)
    );

    // Role-specific actionable checks on session start
    const todayStr = new Date().toISOString().split('T')[0];

    if (user.role === 'student') {
      get(ref(db, 'transactions')).then(tsnap => {
        if (tsnap.exists()) {
          Object.values(tsnap.val()).forEach(tx => {
            if (tx.student_id?.toLowerCase() === user.id?.toLowerCase() && tx.status === 'Borrowed' && tx.expected_return_date <= todayStr) {
              const isOverdue = tx.expected_return_date < todayStr;
              const notifId = `due_alert_${tx.transaction_id}_${todayStr}`;
              get(ref(db, `notifications/${uid}/${notifId}`)).then(nsnap => {
                if (!nsnap.exists()) {
                  sendNotification(uid, isOverdue ? 'Asset Overdue!' : 'Asset Due Today', `Your borrowed asset for transaction ${tx.transaction_id} is due. Please visit the SAO desk.`, notifId);
                }
              });
            }
          });
        }
      });
    }

    if (user.role === 'sao') {
      get(ref(db, 'transactions')).then(tsnap => {
        if (tsnap.exists()) {
          Object.values(tsnap.val()).forEach(tx => {
            if (tx.status === 'Borrowed' && tx.expected_return_date && tx.expected_return_date < todayStr) {
              const notifId = `sao_overdue_${tx.transaction_id}_${todayStr}`;
              get(ref(db, `notifications/${uid}/${notifId}`)).then(nsnap => {
                if (!nsnap.exists()) {
                  sendNotification(uid, 'Overdue Asset Follow-up', `Transaction ${tx.transaction_id} (${tx.student_id}) is past its return date (${tx.expected_return_date}).`, notifId);
                }
              });
            }
          });
        }
      });
    }

    return () => {
      unsubUser();
      unsubUsersList();
      unsubInventory();
      unsubTransactions();
      unsubNotifications();
      unsubGenres();
    };
  }, [user?.uid]);

  const showToast = (message, type = 'success') => { setToast({ message, type }); setTimeout(() => setToast(null), 4000); };
  const clearToast = () => setToast(null);

  const requestConfirm = (title, message, onConfirm) => setConfirmConfig({ isOpen: true, title, message, onConfirm });
  const cancelConfirm = () => setConfirmConfig({ isOpen: false, title: '', message: '', onConfirm: null });
  const executeConfirm = async () => {
    if (confirmConfig.onConfirm) await confirmConfig.onConfirm();
    cancelConfirm();
  };

  const login = async (email, password) => {
    setIsLoading(true);
    try {
      const userCred = await signInWithEmailAndPassword(auth, email, password);
      const snap = await get(ref(db, `users/${userCred.user.uid}`));
      if (snap.exists()) {
        const userData = { uid: userCred.user.uid, ...snap.val() };
        setUser(userData);
        setIsLoading(false);
        return userData;
      } else {
        await signOut(auth);
        throw new Error('Profile missing. Please register a new account.');
      }
    } catch (err) {
      setIsLoading(false);
      throw err;
    }
  };

  const registerUser = async (name, idNumber, email, password, requestedRole) => {
    setIsLoading(true);
    isRegisteringRef.current = true;
    try {
      const userCred = await createUserWithEmailAndPassword(auth, email, password);
      const usersSnap = await get(ref(db, 'users'));
      let adminExists = false;
      if (usersSnap.exists()) adminExists = Object.values(usersSnap.val()).some(u => u.role === 'admin');

      if (requestedRole === 'admin' && adminExists) {
        await userCred.user.delete();
        await signOut(auth);
        throw new Error('admin-exists');
      }

      const assignedRole = (!adminExists && requestedRole === 'admin') ? 'admin' : (requestedRole === 'sao' ? 'sao' : 'student');
      const assignedDepartment = assignedRole === 'sao' ? 'Student Affairs' : (assignedRole === 'admin' ? 'System Administrator' : 'BSIT');
      const defaultPerms = assignedRole === 'admin' ? { create: true, read: true, update: true, delete: true } : 
                           assignedRole === 'sao' ? { create: false, read: true, update: true, delete: false } :
                           { create: false, read: true, update: false, delete: false };

      const newUser = {
        id: idNumber.trim().toUpperCase(), name, email, role: assignedRole, department: assignedDepartment,
        permissions: defaultPerms,
        avatar: `https://ui-avatars.com/api/?name=${name.replace(/ /g, '+')}&background=random&color=fff`
      };
      
      await set(ref(db, `users/${userCred.user.uid}`), newUser);
      await signOut(auth);
      setUser(null);

      return newUser;
    } finally {
      isRegisteringRef.current = false;
      setIsLoading(false);
    }
  };

  const adminCreateUser = async (name, idNumber, email, password, requestedRole) => {
    setIsLoading(true);
    try {
      const apiKey = auth.app.options.apiKey;
      const response = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${apiKey}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, returnSecureToken: false })
      });
      
      const data = await response.json();
      if (!response.ok) {
        if (data.error.message === 'EMAIL_EXISTS') throw new Error('This email is already in use by another account.');
        throw new Error(data.error.message);
      }
      
      const newUid = data.localId;
      const assignedDepartment = requestedRole === 'sao' ? 'Student Affairs' : (requestedRole === 'admin' ? 'System Administrator' : 'BSIT');
      const defaultPerms = requestedRole === 'admin' ? { create: true, read: true, update: true, delete: true } : 
                           requestedRole === 'sao' ? { create: false, read: true, update: true, delete: false } :
                           { create: false, read: true, update: false, delete: false };

      const newUser = {
        id: idNumber.trim().toUpperCase(), name, email, role: requestedRole, department: assignedDepartment,
        permissions: defaultPerms,
        avatar: `https://ui-avatars.com/api/?name=${name.replace(/ /g, '+')}&background=random&color=fff`
      };
      
      await set(ref(db, `users/${newUid}`), newUser);

      showToast('User account successfully provisioned.');
      setIsLoading(false);
      return newUser;
    } catch (err) {
      setIsLoading(false);
      throw err;
    }
  };

  const verifyPassword = async (password) => {
    if (!auth.currentUser || !user) throw new Error('No active session.');
    try {
      const credential = EmailAuthProvider.credential(user.email, password);
      await reauthenticateWithCredential(auth.currentUser, credential);
      return true;
    } catch (error) {
      throw new Error('Incorrect admin password.');
    }
  };

  const exportDatabase = async () => {
    const snap = await get(ref(db, '/'));
    return snap.val();
  };

  const importDatabase = async (jsonData) => {
    const updates = {};
    if (jsonData.inventory) updates['inventory'] = jsonData.inventory;
    if (jsonData.transactions) updates['transactions'] = jsonData.transactions;
    if (jsonData.genres) updates['genres'] = jsonData.genres;
    if (jsonData.users) updates['users'] = jsonData.users;
    if (jsonData.notifications) updates['notifications'] = jsonData.notifications;
    await update(ref(db, '/'), updates);
    await notifyRole('admin', 'Security Alert: Database Restored', `A database backup was imported by ${user?.name || 'Admin'}.`);
  };

  const wipeDatabase = async () => {
    await remove(ref(db, 'inventory'));
    await remove(ref(db, 'transactions'));
    await remove(ref(db, 'genres'));
    await remove(ref(db, 'notifications'));
    await notifyRole('admin', 'Security Alert: Factory Wipe', `Operational database was wiped by ${user?.name || 'Admin'}.`);
  };

  const logout = async () => {
    setIsLoading(true);
    await signOut(auth);
    setIsLoading(false);
  };

  const resetPassword = async (email) => await sendPasswordResetEmail(auth, email);
  
  const changePassword = async (currentPassword, newPassword) => { 
    await verifyPassword(currentPassword);
    await updatePassword(auth.currentUser, newPassword); 
    showToast('Security protocol updated successfully.'); 
  };

  const updateProfile = async (updatedData) => { if (user) { await update(ref(db, `users/${user.uid}`), updatedData); showToast('Profile updated.'); } };
  const updateUserRole = async (userId, newRole) => { await update(ref(db, `users/${userId}`), { role: newRole }); showToast(`Access updated to ${newRole.toUpperCase()}.`); };
  const updateUserPermissions = async (userId, permissions) => { await update(ref(db, `users/${userId}/permissions`), permissions); showToast('Permissions updated.'); };

  const addInventoryItem = async (item) => { 
    await set(ref(db, `inventory/${item.id}`), item); 
    showToast('Asset added successfully.'); 
  };
  
  const updateInventoryItem = async (updatedItem) => {
    const previousItem = inventory.find(i => i.id === updatedItem.id);
    await update(ref(db, `inventory/${updatedItem.id}`), updatedItem);
    
    if (updatedItem.status === 'Damaged' && previousItem?.status !== 'Damaged') {
      await notifyRole('admin', 'Action Required: Damaged Asset', `${updatedItem.name} (${updatedItem.inventory_code}) was marked as Damaged and needs inspection.`);
    }
    showToast('Asset updated.');
  };

  const deleteInventoryItem = async (id) => { await remove(ref(db, `inventory/${id}`)); showToast('Asset removed.', 'warning'); };
  const addGenre = async (name) => { const id = `genre_${Date.now()}`; await set(ref(db, `genres/${id}`), { id, name }); showToast('Category created.'); };
  const deleteGenre = async (id) => { await remove(ref(db, `genres/${id}`)); showToast('Category deleted.', 'warning'); };

  const addTransaction = async (tx) => {
    await set(ref(db, `transactions/${tx.transaction_id}`), tx);
    await notifyRole('sao', 'Pending Approval', `Student ${tx.student_id} submitted a new borrow request (${tx.transaction_id}).`);
  };

  const updateTransaction = async (txId, updates) => {
    await update(ref(db, `transactions/${txId}`), updates);
    const tx = transactions.find(t => t.transaction_id === txId);
    
    if (tx && updates.status) {
      let targetUid = usersList.find(u => u.id?.toLowerCase() === tx.student_id?.toLowerCase())?.uid;

      if (!targetUid) {
        const snap = await get(ref(db, 'users'));
        if (snap.exists()) {
          const match = Object.entries(snap.val()).find(([, u]) => u.id?.toLowerCase() === tx.student_id?.toLowerCase());
          if (match) targetUid = match[0];
        }
      }

      if (targetUid) {
        if (updates.status === 'Borrowed') await sendNotification(targetUid, 'Request Approved', 'Your request was approved. Please claim your asset at the SAO.');
        if (updates.status === 'Declined') await sendNotification(targetUid, 'Request Declined', 'Your borrow request was declined by the SAO.');
        if (updates.status === 'Returned') await sendNotification(targetUid, 'Return Confirmed', 'Your asset return has been successfully processed.');
      }
    }
  };

  const markNotificationRead = async (notifId) => {
    if (!user?.uid) return;
    await update(ref(db, `notifications/${user.uid}/${notifId}`), { read: true });
  };

  const markNotificationsRead = () => {
    if (!user?.uid) return;
    notifications.forEach(async (n) => {
      if (!n.read) await update(ref(db, `notifications/${user.uid}/${n.id}`), { read: true });
    });
  };

  const clearAllNotifications = async () => {
    if (!user?.uid) return;
    await remove(ref(db, `notifications/${user.uid}`));
    setNotifications([]);
  };

  return (
    <AppContext.Provider value={{ 
      inventory, addInventoryItem, updateInventoryItem, deleteInventoryItem,
      genres, addGenre, deleteGenre,
      transactions, addTransaction, updateTransaction, 
      usersList, updateUserRole, updateUserPermissions, notifications, markNotificationRead, markNotificationsRead, clearAllNotifications,
      user, login, registerUser, adminCreateUser, logout, resetPassword, changePassword, updateProfile, hasAdmin,
      verifyPassword, exportDatabase, importDatabase, wipeDatabase,
      isDarkMode, setIsDarkMode, toast, showToast, clearToast, isLoading, isAuthReady,
      requestConfirm, confirmConfig, cancelConfirm, executeConfirm 
    }}>
      {children}
    </AppContext.Provider>
  );
}

export const useApp = () => useContext(AppContext);