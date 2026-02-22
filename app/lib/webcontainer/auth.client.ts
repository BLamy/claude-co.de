/**
 * This client-only module previously re-exported auth from @webcontainer/api.
 * almostnode does not provide an auth API, so we export stubs.
 */

export interface AuthAPI {
  login(): Promise<void>;
  logout(): Promise<void>;
}

export const auth: AuthAPI = {
  async login() {
    console.warn('[auth] Auth API is not available with almostnode runtime');
  },
  async logout() {
    console.warn('[auth] Auth API is not available with almostnode runtime');
  },
};
