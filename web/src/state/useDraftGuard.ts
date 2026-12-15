import { useLayoutEffect, useState } from 'react';

import { registerDraft } from '../router';
export { confirmDiscard } from '../router';

export function useDraftGuard(dirty: boolean, label: string) {
  useLayoutEffect(() => {
    if (!dirty) return;
    return registerDraft(label);
  }, [dirty, label]);
}

// 抽屉的表单由父组件持有，保存成功直接关闭。只有主动离开或取消才需要确认。
export function useDrawerDraft(open: boolean, form: object | null, label: string, close: () => void) {
  const [initial, setInitial] = useState<object | null>(null);
  useLayoutEffect(() => {
    setInitial(open ? form : null);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = open && initial !== null && form !== initial && JSON.stringify(form) !== JSON.stringify(initial);
  useDraftGuard(dirty, label);
  return () => {
    if (!dirty || window.confirm(label + '有未保存的修改。放弃修改并关闭？')) close();
  };
}
