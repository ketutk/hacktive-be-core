import { CookieOptions, Request, Response } from 'express';
import { UnauthorizedError } from '../../lib/errors';
import { sendSuccess } from '../../lib/response';
import { AuthService } from './auth.service';

// Web admin keeps the refresh token in an httpOnly cookie (unreadable by JS); mobile keeps sending it in the body.
// The DB still stores only its SHA-256 hash and rotates it on every refresh.
const REFRESH_COOKIE = 'subsync_rt';

function refreshCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'none',
    path: '/api/v1/auth',
    maxAge: Number(process.env.JWT_ADMIN_REFRESH_DAYS || 1) * 24 * 60 * 60 * 1000,
  };
}

function readRefreshCookie(req: Request): string | undefined {
  const pair = (req.headers.cookie ?? '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${REFRESH_COOKIE}=`));
  return pair ? decodeURIComponent(pair.slice(REFRESH_COOKIE.length + 1)) : undefined;
}

function clearRefreshCookie(res: Response): void {
  const { maxAge: _maxAge, ...opts } = refreshCookieOptions();
  res.clearCookie(REFRESH_COOKIE, opts);
}

export class AuthController {
  constructor(private readonly authService = new AuthService()) {}

  registerCustomer = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.registerCustomer(req.body);
    sendSuccess(res, 201, 'Customer registered successfully', result);
  };

  loginCustomer = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.loginCustomer(req.body);
    sendSuccess(res, 200, 'Customer login successful', result);
  };

  loginAdmin = async (req: Request, res: Response): Promise<void> => {
    const { refreshToken, ...result } = await this.authService.loginAdmin(req.body);
    res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions());
    sendSuccess(res, 200, 'Admin login successful', result);
  };

  refresh = async (req: Request, res: Response): Promise<void> => {
    const fromBody: string | undefined = req.body?.refreshToken;
    const token = fromBody ?? readRefreshCookie(req);
    if (!token) throw new UnauthorizedError('TOKEN_NOT_FOUND', 'Refresh token session not found');
    const result = await this.authService.refreshTokens(token);
    if (fromBody) {
      sendSuccess(res, 200, 'Token refreshed successfully', result);
      return;
    }
    const { refreshToken, ...rest } = result;
    res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions());
    sendSuccess(res, 200, 'Token refreshed successfully', rest);
  };

  logout = async (req: Request, res: Response): Promise<void> => {
    const token: string | undefined = req.body?.refreshToken ?? readRefreshCookie(req);
    clearRefreshCookie(res);
    const result = token ? await this.authService.logout(token, req.auth) : { revoked: false };
    sendSuccess(res, 200, 'Logout successful', result);
  };

  getMe = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.getMe(req.auth!);
    sendSuccess(res, 200, 'Authenticated profile retrieved', result);
  };

  enrollBiometric = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.enrollBiometric(req.auth!.sub, req.body);
    const statusCode = result.created ? 201 : 200;
    sendSuccess(res, statusCode, 'Biometric device enrolled', {
      biometricId: result.biometricId,
      deviceId: result.deviceId,
      isActive: result.isActive,
    });
  };

  issueBiometricChallenge = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.issueBiometricChallenge(
      req.auth!.sub,
      req.body.deviceId
    );
    sendSuccess(res, 200, 'Biometric challenge issued', result);
  };

  verifyBiometric = async (req: Request, res: Response): Promise<void> => {
    const result = await this.authService.verifyBiometricChallengeAndSignature(
      req.auth!.sub,
      req.body
    );
    sendSuccess(res, 200, 'Biometric signature verified', result);
  };

  revokeBiometricDevice = async (req: Request, res: Response): Promise<void> => {
    await this.authService.revokeBiometricDevice(req.auth!.sub, String(req.params.deviceId));
    sendSuccess(res, 200, 'Biometric device revoked', {
      deviceId: String(req.params.deviceId),
      isActive: false,
    });
  };
}
