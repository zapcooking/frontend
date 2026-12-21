/** Runs in the page: cuts a byte off every kept copy, so none can be opened. */
export const damageKept = (name) =>
  new Promise((ok, no) => {
    const open = indexedDB.open(name);
    open.onerror = () => no(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('copies', 'readwrite');
      const all = tx.objectStore('copies').getAll();
      all.onsuccess = () =>
        all.result.forEach((row) =>
          tx.objectStore('copies').put({ ...row, data: row.data.slice(1) })
        );
      tx.oncomplete = () => (open.result.close(), ok());
    };
  });
