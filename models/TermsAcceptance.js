const { pool } = require('../config/database');
const { DEFAULT_TERMS_VERSION, isValidTermsVersion } = require('../utils/termsVersion');

const CONTEXT = Object.freeze({ CHECKOUT: 'checkout', REGISTRATION: 'registration', REACCEPTANCE: 'reacceptance' });

const TERMS_CONTENT_KEY = 'legal_terms';

// La constancia de registro solo vale para una cuenta recién creada: pasado este plazo, o si ya
// existe una para esa cuenta y versión, no se guarda nada (S-003, auditoría 2026-12-05).
const REGISTRATION_WINDOW_MINUTES = 30;

/** Constancia de qué versión de los Términos aceptó cada persona (tabla public.terms_acceptances). */
class TermsAcceptance {
  /**
   * Versión vigente: la que el admin publicó en `site_content` (clave `legal_terms`). Si todavía no
   * editó los Términos, o el valor guardado no tiene un formato válido, rige la versión por defecto.
   */
  static async currentVersion() {
    const { rows } = await pool.query(
      `SELECT value->>'version' AS version
         FROM public.site_content
        WHERE key = $1
        ORDER BY updated_at DESC NULLS LAST
        LIMIT 1`,
      [TERMS_CONTENT_KEY]
    );
    const published = rows[0] && rows[0].version;
    return isValidTermsVersion(published) ? published : DEFAULT_TERMS_VERSION;
  }

  static async hasAccepted(userId, termsVersion) {
    const { rows } = await pool.query(
      'SELECT 1 FROM public.terms_acceptances WHERE user_id = $1 AND terms_version = $2 LIMIT 1',
      [userId, termsVersion]
    );
    return rows.length > 0;
  }

  /**
   * ¿Esta persona aceptó la versión vigente? Vale haberla aceptado al crear la cuenta (la versión viaja
   * en los metadatos del usuario de Supabase) o en una constancia posterior.
   */
  static async statusFor(user) {
    const currentVersion = await TermsAcceptance.currentVersion();
    const accepted = user.termsVersion === currentVersion
      || await TermsAcceptance.hasAccepted(user.id, currentVersion);
    return { currentVersion, accepted };
  }

  /**
   * Constancia del tilde de Términos al registrarse. El endpoint es público, así que solo se guarda
   * si el email es de una cuenta de auth creada hace menos de REGISTRATION_WINDOW_MINUTES y todavía no
   * tiene constancia de registro de esa versión: nadie puede generar constancias a nombre de otro ni
   * llenar la tabla. Queda atada a la cuenta (user_id). Devuelve si guardó algo.
   */
  static async recordRegistration({ email, termsVersion, ip }) {
    const { rowCount } = await pool.query(
      `INSERT INTO public.terms_acceptances (user_id, buyer_email, order_number, terms_version, ip, context)
       SELECT u.id, $1, NULL, $2, $3, $5
         FROM auth.users u
        WHERE lower(u.email) = lower($1)
          AND u.created_at > now() - make_interval(mins => $4)
          AND NOT EXISTS (
            SELECT 1 FROM public.terms_acceptances t
             WHERE t.user_id = u.id AND t.context = $5 AND t.terms_version = $2
          )
        LIMIT 1`,
      [email, termsVersion, ip ?? null, REGISTRATION_WINDOW_MINUTES, CONTEXT.REGISTRATION]
    );
    return rowCount > 0;
  }

  static async record({ userId, buyerEmail, orderNumber, termsVersion, ip, context = CONTEXT.CHECKOUT }) {
    await pool.query(
      `INSERT INTO public.terms_acceptances (user_id, buyer_email, order_number, terms_version, ip, context)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [userId ?? null, buyerEmail, orderNumber ?? null, termsVersion, ip ?? null, context]
    );
  }
}

TermsAcceptance.CONTEXT = CONTEXT;

module.exports = TermsAcceptance;
