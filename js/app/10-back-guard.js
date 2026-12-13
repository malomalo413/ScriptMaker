    // スマホの「戻る」ジェスチャー（画面の端から内側へのスワイプ）でアプリが閉じてしまわないようにする。
    // 履歴に「見張り」を1つ積んでおき、戻る操作はまずアプリの中で受け止める。
    //   1. メニューやダイアログが開いていれば、それを閉じる
    //   2. 台本の画面なら、一覧へ戻る（左上の ← と同じ）
    //   3. 一覧では「もう一度でアプリを閉じます」と案内し、2秒以内にもう一度戻ったときだけ閉じる
    (function initBackGestureGuard() {
      const GUARD_KEY = 'scriptmakerBackGuard';
      const EXIT_WINDOW_MS = 2000;
      let exitTimer = null;
      let toastTimer = null;

      function hasGuard() {
        return !!(history.state && history.state[GUARD_KEY]);
      }

      function armGuard() {
        if (hasGuard()) return;
        try {
          history.pushState({ ...(history.state || {}), [GUARD_KEY]: true }, '', location.href);
        } catch (error) {
          console.warn('戻る操作の見張りを設定できませんでした。', error);
        }
      }

      function cancelExitWindow() {
        if (exitTimer) clearTimeout(exitTimer);
        exitTimer = null;
      }

      function showBackToast(message) {
        let toast = document.getElementById('backGestureToast');
        if (!toast) {
          toast = document.createElement('div');
          toast.id = 'backGestureToast';
          toast.className = 'back-gesture-toast';
          toast.setAttribute('role', 'status');
          toast.setAttribute('aria-live', 'polite');
          document.body.appendChild(toast);
        }
        toast.textContent = message;
        toast.classList.add('visible');
        if (toastTimer) clearTimeout(toastTimer);
        toastTimer = setTimeout(() => toast.classList.remove('visible'), EXIT_WINDOW_MS);
      }

      function closeTopLayer() {
        const menu = document.getElementById('navMenu');
        if (menu && !menu.classList.contains('hidden') && typeof setNavMenuOpen === 'function') {
          setNavMenuOpen(false);
          return true;
        }
        const openModals = Array.from(document.querySelectorAll('.custom-modal:not(.hidden)'));
        const top = openModals[openModals.length - 1];
        if (!top) return false;
        if (top.id === 'appConfirmModal') {
          // 確認画面は「キャンセル」と同じ扱いにする
          const cancel = document.getElementById('appConfirmCancelButton');
          if (cancel) cancel.click();
          else closeModal(top.id);
        } else if (top.id && typeof closeModal === 'function') {
          closeModal(top.id);
        } else {
          top.classList.add('hidden');
        }
        return true;
      }

      function isEditorOpen() {
        const editor = document.getElementById('editorView');
        return !!editor && !editor.classList.contains('hidden');
      }

      window.addEventListener('popstate', () => {
        if (hasGuard()) return;
        if (closeTopLayer()) {
          armGuard();
          return;
        }
        if (isEditorOpen() && typeof goBack === 'function') {
          goBack();
          armGuard();
          return;
        }
        // 一覧画面：見張りを積み直さずに待つ。2秒以内にもう一度戻ると、そのままアプリが閉じる
        showBackToast('もう一度「戻る」でアプリを閉じます');
        cancelExitWindow();
        exitTimer = setTimeout(() => {
          exitTimer = null;
          armGuard();
        }, EXIT_WINDOW_MS);
      });

      // ブラウザは、操作のないまま積まれた履歴を「戻る」で飛ばすことがあるため、
      // 画面に触れたときにも見張りを積み直す（閉じる直前の2秒間に触れた場合は閉じるのを取りやめる）
      const rearmOnInteraction = () => {
        cancelExitWindow();
        armGuard();
      };
      window.addEventListener('pointerdown', rearmOnInteraction, { capture: true, passive: true });
      window.addEventListener('keydown', rearmOnInteraction, { capture: true });
      armGuard();
    })();
