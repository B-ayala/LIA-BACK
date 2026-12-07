const User = require('../models/User');
const logger = require('../utils/logger');
const { INVALID_USER_NAME_MESSAGE } = require('../utils/userValidation');
const { boundedInt } = require('../utils/boundedInt');
const { isUuid } = require('../utils/uuid');

const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;

const invalidId = (res) => res.status(400).json({ success: false, code: 'INVALID_ID', message: 'ID de usuario inválido' });

/**
 * Responde un error de servidor sin exponer internals (detalle de Postgres,
 * mensajes de Supabase, etc.). El detalle real va al log estructurado.
 */
const serverError = (res, action, error) => {
  logger.error(`users_${action}_failed`, { error: error.message });
  return res.status(500).json({
    success: false,
    code: 'INTERNAL_ERROR',
    message: 'No se pudo completar la operación. Reintentá en unos segundos.',
  });
};

// Mensajes de validación de dominio que el modelo lanza intencionalmente
// (ver models/User.js): son los únicos seguros de reenviar al cliente tal cual.
const SAFE_USER_VALIDATION_ERRORS = new Set([
  INVALID_USER_NAME_MESSAGE,
  'El rol debe ser "user" o "admin"',
  'El campo purchase_allowed_exclusive debe ser booleano',
  'Debe proporcionar al menos un campo para actualizar (name, role o purchase_allowed_exclusive)',
  'Usuario no encontrado',
  'No se le puede quitar el rol admin al usuario principal',
  'No se puede eliminar al usuario principal',
  'Solo el usuario principal puede quitarle el rol admin a un administrador',
  'Solo el usuario principal puede eliminar a un administrador',
]);
const MODEL_ERROR_PREFIX = /^Error al (actualizar|eliminar) usuario: /;

const isSafeUserValidationError = (message) =>
  MODEL_ERROR_PREFIX.test(message) && SAFE_USER_VALIDATION_ERRORS.has(message.replace(MODEL_ERROR_PREFIX, ''));

/**
 * @desc    Obtener todos los usuarios
 * @route   GET /api/users
 * @query   ?limit=50&offset=0
 */
exports.getUsers = async (req, res) => {
  try {
    // Acotados: un limit/offset negativo o basura llegaba a Postgres y respondía 500.
    const limit = boundedInt(req.query.limit, DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
    const offset = boundedInt(req.query.offset, 0, 0, Number.MAX_SAFE_INTEGER);

    const result = await User.findAll(limit, offset);

    res.status(200).json({
      success: true,
      count: result.users.length,
      total: result.total,
      limit: result.limit,
      offset: result.offset,
      data: result.users
    });
  } catch (error) {
    return serverError(res, 'list', error);
  }
};

/**
 * @desc    Obtener un usuario por ID
 * @route   GET /api/users/:id
 */
exports.getUserById = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isUuid(id)) return invalidId(res);

    const user = await User.findById(id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado'
      });
    }

    res.status(200).json({
      success: true,
      data: user
    });
  } catch (error) {
    return serverError(res, 'get_by_id', error);
  }
};

/**
 * @desc    Crear un nuevo usuario
 * @route   POST /api/users
 * @note    Con Supabase Auth, el usuario se crea en el frontend y el trigger
 *          automáticamente crea el perfil en public.profiles
 *          Este endpoint es obsoleto pero se mantiene para compatibilidad
 */
exports.createUser = async (req, res) => {
  try {
    // Con Supabase Auth + trigger, el usuario y su perfil se crean automáticamente
    // Este endpoint no debería usarse normalmente
    
    const { name, email } = req.body;

    if (!name || !email) {
      return res.status(400).json({
        success: false,
        message: 'name y email son requeridos'
      });
    }

    // El usuario ya debería estar creado en Supabase Auth
    // y su perfil ya debería existir gracias al trigger
    // Este endpoint es solo una referencia legacy
    res.status(200).json({
      success: true,
      message: 'Usuario debe ser creado a través de Supabase Auth en el frontend',
      data: {
        name,
        email,
        role: 'user',
        note: 'Usar supabase.auth.signUp() en el frontend'
      }
    });
  } catch (error) {
    logger.error('users_create_failed', { error: error.message });
    res.status(400).json({
      success: false,
      message: 'No se pudo completar la operación.'
    });
  }
};

/**
 * @desc    Actualizar un usuario
 * @route   PUT /api/users/:id
 * @body    {name, email, role}
 */
exports.updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    const updateData = req.body;

    if (!isUuid(id)) return invalidId(res);

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Debe proporcionar al menos un campo para actualizar'
      });
    }

    const user = await User.findByIdAndUpdate(id, updateData, req.user.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Usuario actualizado exitosamente',
      data: user
    });
  } catch (error) {
    logger.error('users_update_failed', { error: error.message });

    // El modelo lanza mensajes de validación de dominio conocidos (rol
    // inválido, nombre demasiado largo, no encontrado): son seguros de
    // mostrar. Cualquier otro error (fallo real de Postgres) no se reenvía
    // tal cual al cliente.
    if (isSafeUserValidationError(error.message)) {
      return res.status(400).json({ success: false, message: error.message });
    }

    res.status(400).json({
      success: false,
      message: 'No se pudo actualizar el usuario. Verificá los datos e intentá de nuevo.'
    });
  }
};

/**
 * @desc    Eliminar un usuario
 * @route   DELETE /api/users/:id
 */
exports.deleteUser = async (req, res) => {
  try {
    const { id } = req.params;

    if (!isUuid(id)) return invalidId(res);

    const user = await User.findByIdAndDelete(id, req.user.id);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado'
      });
    }

    res.status(200).json({
      success: true,
      message: 'Usuario eliminado correctamente',
      data: user
    });
  } catch (error) {
    if (isSafeUserValidationError(error.message)) {
      logger.warn('users_delete_rejected', { error: error.message });
      return res.status(400).json({ success: false, message: error.message });
    }
    return serverError(res, 'delete', error);
  }
};

/**
 * @desc    Obtener usuario por user_id (Supabase Auth ID)
 * @route   GET /api/users/auth/:userId
 */
exports.getUserByAuthId = async (req, res) => {
  try {
    const { userId } = req.params;

    if (!isUuid(userId)) return invalidId(res);

    const user = await User.findByUserId(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Usuario no encontrado'
      });
    }

    res.status(200).json({
      success: true,
      data: user
    });
  } catch (error) {
    return serverError(res, 'get_by_auth_id', error);
  }
};
