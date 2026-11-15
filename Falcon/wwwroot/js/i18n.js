// Translations (English / Russian).
//   t('login.title')                     -> text in the current language
//   t('air.updated', { time: '12:00' })  -> "{time}" placeholders are replaced
// Static HTML is translated through attributes:
//   <span data-i18n="key">  <input data-i18n-placeholder="key">  <x data-i18n-aria="key">
// Panel headers (RESOURCE_MONITOR, ...) and menu titles are terminal-style ids
// and intentionally stay the same in every language.
// To add a language: add it to LANGUAGES, copy the `en` block and translate it.

import { loadLocal, saveLocal } from './prefs.js';

export const LANGUAGES = ['en', 'ru'];
const LANG_KEY = 'falcon.lang';

const dict = {
  en: {
    'app.noscript': 'Falcon needs JavaScript (in Tor Browser use the "Standard" or "Safer" security level).',
    'app.skip': 'Skip to content',
    'app.menu': 'Menu',
    'app.connecting': 'connecting...',
    'app.logout': 'LOGOUT',
    'app.theme': 'theme',
    'app.lang': 'language',
    'app.helpHint': 'HOTKEYS',
    'app.loading': '> loading module...',
    'app.loadFailed': '> failed to load module: {msg}',
    'app.sessionOpened': 'session opened for {user}',
    'app.themeChanged': 'theme: {name}',
    'app.langChanged': 'language: English',
    'app.prefsFailed': 'preferences not saved: {msg}',

    'link.label': 'LINK',
    'link.online': 'ONLINE',
    'link.offline': 'OFFLINE',
    'link.connecting': 'CONNECTING',
    'link.reconnecting': 'RECONNECTING',
    'hub.connected': '{path}: connected',
    'hub.reconnecting': '{path}: reconnecting',
    'hub.reconnected': '{path}: reconnected',
    'hub.failed': '> hub connection failed: {msg}',

    'theme.falcon': 'Falcon (cyan)',
    'theme.phosphor': 'Phosphor (green)',
    'theme.amber': 'Amber',
    'theme.neon': 'Neon',
    'theme.paper': 'Paper (light)',

    'help.title': 'HOTKEYS',
    'help.sections': 'open section 1-9 from the menu',
    'help.altSections': 'the same, even while typing in a field',
    'help.menu': 'move through the menu',
    'help.focus': 'jump to the first input field',
    'help.theme': 'next theme',
    'help.lang': 'switch language EN / RU',
    'help.help': 'show this help',
    'help.escape': 'close window / leave input field',
    'help.panel': 'This section',
    'help.close': 'CLOSE',
    'help.layoutNote': 'Keys work in any keyboard layout (EN or RU).',

    'login.banner': '> restricted system. authorized users only.',
    'login.user': 'login:',
    'login.password': 'password:',
    'login.remember': 'remember me',
    'login.submit': 'LOGIN',
    'login.waiting': 'awaiting credentials_',
    'login.checking': 'authenticating...',
    'login.granted': 'access granted',

    'dash.reading': '> reading /proc...',
    'dash.host': 'HOST',
    'dash.os': 'OS',
    'dash.runtime': 'RUNTIME',
    'dash.cpu': 'CPU',
    'dash.cores': '{n} cores',
    'dash.temp': 'TEMP',
    'dash.load': 'LOAD',
    'dash.mem': 'MEM',
    'dash.app': 'FALCON',
    'dash.uptime': 'UPTIME',
    'dash.uptimeValue': 'sys {sys} | app {app}',
    'dash.na': 'n/a',
    'dash.ledOn': 'LED ON',
    'dash.ledOff': 'LED OFF',
    'dash.noActions': '> no actions available',
    'dash.backOnline': 'status: back online',

    'wled.querying': '> querying controller...',
    'wled.loading': 'loading...',
    'wled.powerOn': 'POWER ON',
    'wled.powerOff': 'POWER OFF',
    'wled.apply': 'APPLY',
    'wled.power': 'POWER',
    'wled.brightness': 'BRIGHTNESS',
    'wled.preset': 'PRESET',
    'wled.on': 'ON',
    'wled.off': 'OFF',
    'wled.noPresets': '> no presets saved on the controller',
    'wled.logPower': 'wled: power {state}',
    'wled.logColor': 'wled: color {hex}',
    'wled.logPreset': 'wled: preset {name}',
    'wled.keyOn': 'power on',
    'wled.keyOff': 'power off',
    'wled.keyColor': 'apply color',

    'air.waiting': '> waiting for sensor data...',
    'air.updated': '> last update: {time}',
    'air.time': 'TIME',
    'air.temp': 'TEMP',
    'air.humidity': 'HUMIDITY',
    'air.rh': 'RH',
    'air.battery': 'BATTERY',
    'air.signal': 'signal {value}',
    'air.demo': 'DEMO DATA',
    'air.offline': 'SENSOR OFFLINE',

    'chat.placeholder': 'message... (Enter)',
    'chat.send': 'SEND',
    'chat.keyWrite': 'start typing a message',
    'chat.attach': 'attach files',
    'chat.uploading': 'UPLOADING...',

    'files.mine': 'MY_FILES',
    'files.shared': 'SHARED',
    'files.upload': 'UPLOAD',
    'files.keyUpload': 'upload files',
    'files.dropHint': '> drop files here or press UPLOAD',
    'files.name': 'NAME',
    'files.size': 'SIZE',
    'files.date': 'DATE',
    'files.owner': 'OWNER',
    'files.empty': '> no files yet',
    'files.free': 'free: {size}',
    'files.download': 'GET',
    'files.delete': 'DEL',
    'files.confirmDelete': 'Delete {name}?',
    'files.deleted': '{name}: deleted',

    'upload.tooLarge': '{name}: larger than {max} - not sent',
    'upload.done': 'uploaded: {name}',
    'upload.cancel': 'cancel',
    'upload.cancelled': 'Upload cancelled',

    'admin.access': 'ACCESS',
    'admin.login': 'LOGIN',
    'admin.name': 'NAME',
    'admin.all': 'all sections',
    'admin.tagAdmin': ' [admin]',
    'admin.tagLocked': ' [locked]',
    'admin.passwd': 'PASSWD',
    'admin.delete': 'DEL',
    'admin.formLogin': 'login:',
    'admin.formName': 'display name:',
    'admin.formPassword': 'password (min 12):',
    'admin.create': 'CREATE USER',
    'admin.updated': '{user}: access updated',
    'admin.promptPassword': 'New password for {user} (min 12 characters):',
    'admin.passwordChanged': '{user}: password changed',
    'admin.confirmDelete': 'Delete user {user}?',
    'admin.deleted': '{user}: deleted',
    'admin.created': 'user {user} created',
    'admin.keyNew': 'new user form',

    'err.network': 'No connection to the server',
    'err.http429': 'Too many attempts, wait a minute',
    'err.http403': 'Access denied',
    'err.http404': 'Not found',
    'err.MissingCredentials': 'Enter login and password',
    'err.InvalidCredentials': 'Invalid login or password',
    'err.LockedOut': 'Too many attempts. The account is temporarily locked.',
    'err.CannotDeleteSelf': 'You cannot delete yourself',
    'err.WledNotConfigured': 'WLED is not configured: set Wled:Host in appsettings.json',
    'err.WledUnreachable': 'WLED is not responding',
    'err.MessageLength': 'Message must be 1 to 1000 characters',
    'err.FileTooLarge': 'File is too large for the server',
    'err.NotEnoughSpace': 'Not enough free disk space on the server',
    'err.AccessDenied': 'Access denied',
    'err.InvalidScope': 'Unknown upload target',
    'err.InvalidSize': 'Invalid file size',
    'err.ChunkTooLarge': 'Upload chunk is too large',
    'err.UploadFinished': 'Upload already finished',
    'err.Incomplete': 'Upload is incomplete',
    'err.OffsetMismatch': 'Upload position mismatch',
    'err.AttachmentInvalid': 'Attachment not found or already sent',
    'err.TooManyAttachments': 'At most 10 attachments per message',
    'err.PasswordTooShort': 'Password is too short (min 12 characters)',
    'err.DuplicateUserName': 'This login is already taken',
    'err.InvalidUserName': 'Login may contain only latin letters, digits and -._@+',
    'err.InvalidTheme': 'Unknown theme',
    'err.InvalidLanguage': 'Unsupported language',
  },

  ru: {
    'app.noscript': 'Falcon требует JavaScript (в Tor Browser: уровень безопасности «Стандартный» или «Повышенный»).',
    'app.skip': 'Перейти к содержимому',
    'app.menu': 'Меню',
    'app.connecting': 'подключение...',
    'app.logout': 'ВЫЙТИ',
    'app.theme': 'тема',
    'app.lang': 'язык',
    'app.helpHint': 'КЛАВИШИ',
    'app.loading': '> загрузка модуля...',
    'app.loadFailed': '> не удалось загрузить модуль: {msg}',
    'app.sessionOpened': 'сеанс открыт: {user}',
    'app.themeChanged': 'тема: {name}',
    'app.langChanged': 'язык: русский',
    'app.prefsFailed': 'настройки не сохранены: {msg}',

    'link.label': 'СВЯЗЬ',
    'link.online': 'ОНЛАЙН',
    'link.offline': 'ОФЛАЙН',
    'link.connecting': 'ПОДКЛЮЧЕНИЕ',
    'link.reconnecting': 'ПЕРЕПОДКЛЮЧЕНИЕ',
    'hub.connected': '{path}: подключено',
    'hub.reconnecting': '{path}: переподключение',
    'hub.reconnected': '{path}: связь восстановлена',
    'hub.failed': '> не удалось подключиться: {msg}',

    'theme.falcon': 'Falcon (голубая)',
    'theme.phosphor': 'Фосфор (зелёная)',
    'theme.amber': 'Янтарь',
    'theme.neon': 'Неон',
    'theme.paper': 'Бумага (светлая)',

    'help.title': 'HOTKEYS',
    'help.sections': 'открыть раздел 1-9 из меню',
    'help.altSections': 'то же самое, даже во время набора текста',
    'help.menu': 'перемещение по меню',
    'help.focus': 'перейти в первое поле ввода',
    'help.theme': 'следующая тема',
    'help.lang': 'переключить язык EN / RU',
    'help.help': 'показать эту подсказку',
    'help.escape': 'закрыть окно / выйти из поля ввода',
    'help.panel': 'Этот раздел',
    'help.close': 'ЗАКРЫТЬ',
    'help.layoutNote': 'Клавиши работают в любой раскладке (EN или RU).',

    'login.banner': '> закрытая система. только для своих.',
    'login.user': 'логин:',
    'login.password': 'пароль:',
    'login.remember': 'запомнить меня',
    'login.submit': 'ВОЙТИ',
    'login.waiting': 'ожидание ввода_',
    'login.checking': 'проверка...',
    'login.granted': 'доступ разрешён',

    'dash.reading': '> чтение /proc...',
    'dash.host': 'ХОСТ',
    'dash.os': 'ОС',
    'dash.runtime': 'СРЕДА',
    'dash.cpu': 'ЦП',
    'dash.cores': 'ядер: {n}',
    'dash.temp': 'ТЕМП',
    'dash.load': 'НАГРУЗКА',
    'dash.mem': 'ПАМЯТЬ',
    'dash.app': 'FALCON',
    'dash.uptime': 'АПТАЙМ',
    'dash.uptimeValue': 'сист {sys} | прил {app}',
    'dash.na': 'н/д',
    'dash.ledOn': 'LED ВКЛ',
    'dash.ledOff': 'LED ВЫКЛ',
    'dash.noActions': '> нет доступных действий',
    'dash.backOnline': 'статус: связь восстановлена',

    'wled.querying': '> опрос контроллера...',
    'wled.loading': 'загрузка...',
    'wled.powerOn': 'ВКЛЮЧИТЬ',
    'wled.powerOff': 'ВЫКЛЮЧИТЬ',
    'wled.apply': 'ПРИМЕНИТЬ',
    'wled.power': 'ПИТАНИЕ',
    'wled.brightness': 'ЯРКОСТЬ',
    'wled.preset': 'ПРЕСЕТ',
    'wled.on': 'ВКЛ',
    'wled.off': 'ВЫКЛ',
    'wled.noPresets': '> на контроллере нет сохранённых пресетов',
    'wled.logPower': 'wled: питание {state}',
    'wled.logColor': 'wled: цвет {hex}',
    'wled.logPreset': 'wled: пресет {name}',
    'wled.keyOn': 'включить',
    'wled.keyOff': 'выключить',
    'wled.keyColor': 'применить цвет',

    'air.waiting': '> ожидание данных датчика...',
    'air.updated': '> обновлено: {time}',
    'air.time': 'ВРЕМЯ',
    'air.temp': 'ТЕМП',
    'air.humidity': 'ВЛАЖНОСТЬ',
    'air.rh': 'ВЛАЖН',
    'air.battery': 'БАТАРЕЯ',
    'air.signal': 'сигнал {value}',
    'air.demo': 'ДЕМО-ДАННЫЕ',
    'air.offline': 'ДАТЧИК НЕ НА СВЯЗИ',

    'chat.placeholder': 'сообщение... (Enter)',
    'chat.send': 'ОТПРАВИТЬ',
    'chat.keyWrite': 'начать писать сообщение',
    'chat.attach': 'прикрепить файлы',
    'chat.uploading': 'ЗАГРУЗКА...',

    'files.mine': 'МОИ_ФАЙЛЫ',
    'files.shared': 'ОБЩИЕ',
    'files.upload': 'ЗАГРУЗИТЬ',
    'files.keyUpload': 'загрузить файлы',
    'files.dropHint': '> перетащите файлы сюда или нажмите ЗАГРУЗИТЬ',
    'files.name': 'ИМЯ',
    'files.size': 'РАЗМЕР',
    'files.date': 'ДАТА',
    'files.owner': 'ВЛАДЕЛЕЦ',
    'files.empty': '> файлов пока нет',
    'files.free': 'свободно: {size}',
    'files.download': 'СКАЧАТЬ',
    'files.delete': 'УДАЛИТЬ',
    'files.confirmDelete': 'Удалить {name}?',
    'files.deleted': '{name}: удалён',

    'upload.tooLarge': '{name}: больше {max} - не отправлен',
    'upload.done': 'загружено: {name}',
    'upload.cancel': 'отменить',
    'upload.cancelled': 'Загрузка отменена',

    'admin.access': 'ДОСТУП',
    'admin.login': 'ЛОГИН',
    'admin.name': 'ИМЯ',
    'admin.all': 'все разделы',
    'admin.tagAdmin': ' [админ]',
    'admin.tagLocked': ' [заблокирован]',
    'admin.passwd': 'ПАРОЛЬ',
    'admin.delete': 'УДАЛИТЬ',
    'admin.formLogin': 'логин:',
    'admin.formName': 'отображаемое имя:',
    'admin.formPassword': 'пароль (от 12 символов):',
    'admin.create': 'СОЗДАТЬ',
    'admin.updated': '{user}: доступ обновлён',
    'admin.promptPassword': 'Новый пароль для {user} (от 12 символов):',
    'admin.passwordChanged': '{user}: пароль изменён',
    'admin.confirmDelete': 'Удалить пользователя {user}?',
    'admin.deleted': '{user}: удалён',
    'admin.created': 'пользователь {user} создан',
    'admin.keyNew': 'форма нового пользователя',

    'err.network': 'Нет связи с сервером',
    'err.http429': 'Слишком много попыток, подождите минуту',
    'err.http403': 'Доступ запрещён',
    'err.http404': 'Не найдено',
    'err.MissingCredentials': 'Введите логин и пароль',
    'err.InvalidCredentials': 'Неверный логин или пароль',
    'err.LockedOut': 'Слишком много попыток. Аккаунт временно заблокирован.',
    'err.CannotDeleteSelf': 'Нельзя удалить самого себя',
    'err.WledNotConfigured': 'WLED не настроен: укажите Wled:Host в appsettings.json',
    'err.WledUnreachable': 'WLED не отвечает',
    'err.MessageLength': 'Сообщение должно быть от 1 до 1000 символов',
    'err.FileTooLarge': 'Файл слишком большой для сервера',
    'err.NotEnoughSpace': 'На сервере не хватает места на диске',
    'err.AccessDenied': 'Доступ запрещён',
    'err.InvalidScope': 'Неизвестное место загрузки',
    'err.InvalidSize': 'Неверный размер файла',
    'err.ChunkTooLarge': 'Слишком большая часть загрузки',
    'err.UploadFinished': 'Загрузка уже завершена',
    'err.Incomplete': 'Файл загружен не полностью',
    'err.OffsetMismatch': 'Сбой позиции загрузки',
    'err.AttachmentInvalid': 'Вложение не найдено или уже отправлено',
    'err.TooManyAttachments': 'Не больше 10 вложений в сообщении',
    'err.PasswordTooShort': 'Пароль слишком короткий (минимум 12 символов)',
    'err.DuplicateUserName': 'Такой логин уже занят',
    'err.InvalidUserName': 'Логин может содержать только латиницу, цифры и -._@+',
    'err.InvalidTheme': 'Неизвестная тема',
    'err.InvalidLanguage': 'Язык не поддерживается',
  },
};

// Saved choice -> otherwise the browser language -> otherwise English.
function pick(value) {
  if (LANGUAGES.includes(value)) return value;
  return (navigator.language || '').toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

let lang = pick(loadLocal(LANG_KEY));
document.documentElement.lang = lang;

const listeners = new Set();

export const getLang = () => lang;

/** Subscribe to language changes; returns an unsubscribe function. */
export function onLangChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function setLang(value) {
  const next = pick(value);
  saveLocal(LANG_KEY, next);
  if (next === lang) return lang;
  lang = next;
  document.documentElement.lang = lang;
  applyStatic();
  listeners.forEach((fn) => fn(lang));
  return lang;
}

export function has(key) {
  return key in dict[lang] || key in dict.en;
}

export function t(key, params = {}) {
  const text = dict[lang][key] ?? dict.en[key] ?? key;
  return text.replace(/\{(\w+)\}/g, (_, name) => params[name] ?? '');
}

/** Translates every element with data-i18n* attributes inside root. */
export function applyStatic(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  root.querySelectorAll('[data-i18n-aria]').forEach((el) => el.setAttribute('aria-label', t(el.dataset.i18nAria)));
  root.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
}
