"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import {
  getFirebaseAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  signOut as firebaseSignOut,
  onAuthStateChanged,
  type User,
} from "@/lib/firebase";

export type AuthContextValue = {
  user: User | null;
  session: User | null;
  loading: boolean;
  isLoading: boolean;
  isSessionExpired: boolean;
  signIn: (email: string, password: string) => Promise<{ error?: string }>;
  signUp: (email: string, password: string, fullName?: string) => Promise<{ error?: string }>;
  signOut: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const auth = getFirebaseAuth();
    if (!auth) {
      setLoading(false);
      return;
    }

    const unsubscribe = onAuthStateChanged(auth, (nextUser) => {
      setUser(nextUser);
      setLoading(false);
    });

    return () => unsubscribe();
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const auth = getFirebaseAuth();
    if (!auth) return { error: "Firebase Auth is not initialized." };
    try {
      await signInWithEmailAndPassword(auth, email, password);
      return {};
    } catch (err: any) {
      return { error: err?.message || "Failed to sign in." };
    }
  }, []);

  const signUp = useCallback(async (email: string, password: string, _fullName?: string) => {
    const auth = getFirebaseAuth();
    if (!auth) return { error: "Firebase Auth is not initialized." };
    try {
      await createUserWithEmailAndPassword(auth, email, password);
      return {};
    } catch (err: any) {
      if (err?.code === "auth/email-already-in-use") {
        return signIn(email, password);
      }
      return { error: err?.message || "Failed to create account." };
    }
  }, [signIn]);

  const signOut = useCallback(async () => {
    const auth = getFirebaseAuth();
    if (!auth) return;
    await firebaseSignOut(auth);
    setUser(null);
  }, []);

  const value = useMemo(
    () => ({
      user,
      session: user,
      loading,
      isLoading: loading,
      isSessionExpired: false,
      signIn,
      signUp,
      signOut,
    }),
    [user, loading, signIn, signUp, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
