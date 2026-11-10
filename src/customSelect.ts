/**
 * 【概要】select 要素の見た目を、パネルのデザイン（地域の検索候補と同じ、暗いすりガラスの一覧）にそろえる。
 *
 * 【仕組み】
 *   標準の select は、開いたときの一覧を OS が描くため、CSS で見た目を変えられない。
 *   そこで、元の select は隠したまま「値の置き場所」として残し、代わりのボタンと一覧を作る。
 *   一覧で選ぶと、元の select の値を変えて change イベントを送るので、main.ts の処理（modeSelect.value を読む・
 *   change を待つ）は、そのまま動く。選択肢の追加・削除は MutationObserver で見張り、一覧を作り直す。
 */
export interface CustomSelect {
  /** 【概要】元の select の値が JavaScript から直接変えられたときに呼び、ボタンの表示を合わせる */
  sync(): void;
}

let instanceCount = 0; // 一覧の id を重ならないようにするための番号

/**
 * 【概要】select 要素を、デザインをそろえたドロップダウンに置き換える。
 * 【引数】select - 置き換える select 要素（隠して、値の置き場所として使い続ける）
 * 【戻り値】表示を合わせるための sync を持つオブジェクト
 */
export function enhanceSelect(select: HTMLSelectElement): CustomSelect {
  const listId = `custom-select-list-${++instanceCount}`;

  const wrapper = document.createElement('div');
  wrapper.className = 'custom-select';

  const button = document.createElement('button');
  button.type = 'button';
  button.id = `${select.id}Button`;
  button.className = 'custom-select-button';
  button.setAttribute('aria-haspopup', 'listbox');
  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', listId);
  const buttonText = document.createElement('span');
  button.append(buttonText);
  button.insertAdjacentHTML(
    'beforeend',
    '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  );

  const list = document.createElement('ul');
  list.id = listId;
  list.className = 'custom-select-list';
  list.setAttribute('role', 'listbox');
  list.tabIndex = -1;
  list.hidden = true;

  wrapper.append(button, list);
  select.after(wrapper);
  select.hidden = true;
  // 元の select を指していた label（for="floodMode"）を、代わりのボタンに付け替える
  for (const label of document.querySelectorAll<HTMLLabelElement>(`label[for="${select.id}"]`)) {
    label.htmlFor = button.id;
  }

  let items: HTMLLIElement[] = []; // 選べる項目（グループの見出しは含まない）
  let activeIndex = -1; // キーボードで選んでいる項目

  /**
   * 【概要】元の select の選択肢（optgroup を含む）から、一覧を作り直す。
   * 【戻り値】なし
   */
  const rebuild = (): void => {
    items = [];
    const children: HTMLLIElement[] = [];
    const addOption = (option: HTMLOptionElement): void => {
      const item = document.createElement('li');
      item.setAttribute('role', 'option');
      item.dataset.value = option.value;
      item.textContent = option.textContent;
      item.addEventListener('mousedown', (event) => event.preventDefault()); // ボタンからフォーカスを奪わない
      item.addEventListener('click', () => choose(option.value));
      items.push(item);
      children.push(item);
    };
    for (const child of select.children) {
      if (child instanceof HTMLOptGroupElement) {
        if (child.children.length === 0) continue; // 中身のないグループは見出しも出さない
        const heading = document.createElement('li');
        heading.className = 'custom-select-group';
        heading.setAttribute('role', 'presentation');
        heading.textContent = child.label;
        children.push(heading);
        for (const option of child.querySelectorAll('option')) addOption(option);
      } else if (child instanceof HTMLOptionElement) {
        addOption(child);
      }
    }
    list.replaceChildren(...children);
    sync();
  };

  /**
   * 【概要】ボタンの文字と、一覧の「選ばれている項目」の印を、元の select の値に合わせる。
   * 【戻り値】なし
   */
  const sync = (): void => {
    buttonText.textContent = select.selectedOptions[0]?.textContent ?? '';
    for (const item of items) {
      item.setAttribute('aria-selected', String(item.dataset.value === select.value));
    }
  };

  /**
   * 【概要】キーボードで選んでいる項目を強調し、一覧の見える位置までスクロールする。
   * 【引数】index - 項目の番号
   * 【戻り値】なし
   */
  const setActive = (index: number): void => {
    activeIndex = index;
    items.forEach((item, i) => item.classList.toggle('active', i === index));
    items[index]?.scrollIntoView({ block: 'nearest' });
  };

  /**
   * 【概要】一覧を開く・閉じる。
   * 【引数】open - 開くなら true
   * 【戻り値】なし
   */
  const setOpen = (open: boolean): void => {
    list.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    if (open) {
      sync();
      setActive(items.findIndex((item) => item.dataset.value === select.value));
    }
  };

  /**
   * 【概要】項目を選び、元の select の値を変えて change イベントを送る（main.ts の処理が動く）。
   * 【引数】value - 選んだ項目の値
   * 【戻り値】なし
   */
  const choose = (value: string): void => {
    setOpen(false);
    if (select.value !== value) {
      select.value = value;
      select.dispatchEvent(new Event('change'));
    }
    sync();
  };

  // ※ list.hidden は、新しい TypeScript の型定義では boolean | 'until-found'（文字列も入りうる）なので、
  //   開閉の状態は、ボタンの aria-expanded（必ず 'true' / 'false'）から読み取る
  button.addEventListener('click', () => setOpen(button.getAttribute('aria-expanded') !== 'true'));
  button.addEventListener('blur', () => setOpen(false));
  // キーボード操作：↓↑ で移動（閉じていれば開く）、Enter・Space で決定、Esc で閉じる
  button.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (list.hidden) {
        setOpen(true);
        return;
      }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((activeIndex + step + items.length) % items.length);
    } else if ((event.key === 'Enter' || event.key === ' ') && !list.hidden) {
      event.preventDefault();
      const value = items[activeIndex]?.dataset.value;
      if (value !== undefined) choose(value);
    } else if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault();
      setOpen(false);
    }
  });

  // 選択肢が追加・削除されたら（地域が変わって、公式シナリオが変わったときなど）、一覧を作り直す
  new MutationObserver(rebuild).observe(select, { childList: true, subtree: true });
  select.addEventListener('change', sync);
  rebuild();

  return { sync };
}
