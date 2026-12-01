// Storage for the archive. Everything is saved by the desktop program into catalogue.sqlite
// in the archive folder; this file just passes requests across to it.
const D = window.desktop;

export const STORES = ['letters', 'pages', 'people', 'places', 'meta', 'events'];

export const getAll = store => D['db:getAll'](store);
export const put = (store, value) => D['db:batch']([{ store, value }]);
// ops = [{store, value, note?} | {store, deleteId}]
export const batch = ops => (ops.length ? D['db:batch'](ops.map(o => (o.value ? { store: o.store, value: stripBlobs(o.value), note: o.note } : o))) : Promise.resolve());
export const history = (store, id) => D['db:history'](store, id);
export const historyEntry = hid => D['db:historyEntry'](hid);

// Records never carry image data; scans live as files.
function stripBlobs(v) {
  if (v && (v.image || v.thumb)) { const { image, thumb, ...rest } = v; return rest; }
  return v;
}
