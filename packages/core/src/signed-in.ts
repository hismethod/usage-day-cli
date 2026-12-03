import { GITHUB_HANDLE_PATTERN } from './brand.js';
import { maskEmail } from './privacy.js';

/** The ways into an account the app and the site offer. */
export type SignInMethod = 'github' | 'google' | 'apple';
const METHODS: readonly SignInMethod[] = ['github', 'google', 'apple'];
/** The sign-in buttons the site shows when Clerk is set up (enabled in the Clerk dashboard); the front page is drawn ahead with these. */
export const CLERK_SIGN_IN_PROVIDERS = ['github', 'google'] as const;

/** Who is signed in, as a screen names it: never the whole email address. */
export interface SignedInProfile {
  /** How this device signed in; absent when it cannot tell. */
  provider?: SignInMethod;
  /** GitHub username, without `@`, only when GitHub is how this device signed in. */
  handle?: string;
  name?: string;
  /** Masked (`hi•••@gmail.com`). */
  email?: string;
  /** The other ways into the same account (GitHub beside a Google sign-in). */
  linked?: SignInMethod[];
}

/** The parts of a Clerk `User` this reads, nothing else. */
export interface SignedInUser {
  username?: string | null;
  fullName?: string | null;
  primaryEmailAddress?: { emailAddress?: string } | null;
  externalAccounts?: ReadonlyArray<{ provider?: string; username?: string | null; emailAddress?: string | null }>;
}

/**
 * One person can have GitHub and Google on one account, and the first one linked is not the one in
 * use. `signedInWith` is how this device signed in (each app records it at sign-in); without it, a
 * lone way in is that way and several stay unnamed. The app's settings row and the site's account
 * name both read this.
 */
export function signedInProfile(user: SignedInUser | null | undefined, signedInWith?: SignInMethod): SignedInProfile | null {
  if (!user) return null;
  const externals = (user.externalAccounts ?? [])
    .map((a) => ({ ...a, provider: String(a.provider).replace(/^oauth_/, '') as SignInMethod }))
    .filter((a) => METHODS.includes(a.provider));
  const methods = [...new Set(externals.map((a) => a.provider))];
  const provider = signedInWith ?? (methods.length === 1 ? methods[0] : undefined);
  const external = externals.find((a) => a.provider === provider);
  const username = external?.username ?? user.username;
  const handle = provider === 'github' && username && GITHUB_HANDLE_PATTERN.test(username) ? username : undefined;
  const name = user.fullName?.trim() || undefined;
  const address = external?.emailAddress || user.primaryEmailAddress?.emailAddress || undefined;
  const linked = methods.filter((p) => p !== provider);
  return {
    ...(provider ? { provider } : {}),
    ...(handle ? { handle } : {}),
    ...(name ? { name } : {}),
    ...(address ? { email: maskEmail(address) } : {}),
    ...(linked.length > 0 ? { linked } : {}),
  };
}

/** Is `v` one of the ways in (a value read back from storage)? */
export const isSignInMethod = (v: unknown): v is SignInMethod => METHODS.includes(v as SignInMethod);

/**
 * Why someone deletes their account (item 109): asked once on the app and the web alike, never
 * required, no free text. The server keeps the key with nothing that names the person.
 */
export const EXIT_REASONS = ['no_use', 'pc_hard', 'privacy', 'other_account', 'other'] as const;
export type ExitReason = (typeof EXIT_REASONS)[number];
export const isExitReason = (v: unknown): v is ExitReason => EXIT_REASONS.includes(v as ExitReason);
