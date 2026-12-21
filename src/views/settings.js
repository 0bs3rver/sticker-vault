/**
 * 设置页：四区纵排（Vision 视觉模型 → 数据安全 → 问题反馈 → 关于与支持）。
 * 数据安全区 = A4 告知面 + 导出/导入 + B7 清空（骨架/绑定都在 `src/ui/dataSafety.js`）；
 * Vision 区 = provider 表单 + 保存 + 测试连接 + B25 A1 Key 获取指引区块（两区均既有）；
 * 问题反馈区 = 导出日志（日志机制见 `src/services/requestLog.js`）+ GitHub Issues + 结果行；
 * 关于与支持区 = 版本。
 * 选择器 id 与文案按设计定案；测试连接失败不阻塞保存；storageError 时显单源常量 STORAGE_UNAVAILABLE。
 */
import {
  saveConfig,
  loadConfig,
  mergeConfig,
  validateConfig,
  testVision,
} from '../services/providerConfig.js';
import { helpBtn, helpBody, bindHelp } from '../ui/help.js';
import { STORAGE_UNAVAILABLE } from '../services/userCopy.js';
import { dataSafetyHtml, bindDataSafety, saveTextToDevice } from '../ui/dataSafety.js';
import { exportRequestLog } from '../services/requestLog.js';
import { APP_VERSION } from '../version.js';
import { ISSUES_URL, ISSUES_LABEL } from '../ui/supportInfo.js';

const VISION_FIELDS = [
  ['vision-baseurl', 'API 地址'],
  ['vision-key', 'API Key'],
  ['vision-model', '模型'],
];

/** 模块级问号正文（B16 pen批4 · 四坑+三样例值（用户点：例要含地址/Key/模型）） */
const VISION_HELP =
  '<div>地址填到域名为止，别带接口路径。例 https://api.deepseek.com</div>' +
  '<div>Key 是 sk- 开头的密钥，只存手机不上传。例 sk-xxxxxxxx</div>' +
  '<div>模型照后台列表抄，区分大小写。例 deepseek-flash</div>' +
  '<div>三样都在服务商后台或接口文档里。</div>';

/**
 * A1 · Key 获取指引区块（B25 设计 §3.1 · 常驻可见 · 文案逐字见设计档 §9 表一）。
 * 载体取独立类名 `vision-guide`：`.view-desc` 被 help.spec 的「每页恰 1」形态计数守着，不得占用。
 * 外链取同帧 `<a href>`（无 `target`）——WebView 同帧导航经 launchIntent 外开（设计档 §3.1 证据链 / AC-2）。
 */
const A1_GUIDE = `
        <div id="vision-key-guide" class="vision-guide">
          <p>标注按量计费——钱花在你自己在服务商开的账号里，这个 app 不收款。</p>
          <p>量级参考：100 张不到一块钱（按 deepseek-v4.1-flash 实测；以你账号里的实际账单为准）。</p>
          <p>拿 Key 三步：① 打开 <a href="https://platform.deepseek.com/" rel="noopener noreferrer">DeepSeek 开放平台</a>注册并登录；② 进左侧「API keys」页创建 Key，把 sk- 开头的串填到上面的「API Key」；③ 余额不够时在平台的<a href="https://platform.deepseek.com/top_up" rel="noopener noreferrer">充值页</a>充值。</p>
        </div>`;

/** 字段行（D2 改造：div 容器 + field-head[label[for]]]——B16 pen批3 字段问号上收模块级） */
function fieldRow(id, label) {
  const type = 'text';
  return `
      <div class="field">
        <div class="field-head">
          <label for="${id}">${label}</label>
        </div>
        <input id="${id}" type="${type}" autocomplete="off" />
        <span class="field-error" id="err-${id}"></span>
      </div>`;
}

function readForm(root) {
  const val = (id) => root.querySelector(`#${id}`).value.trim();
  return {
    vision: {
      baseUrl: val('vision-baseurl'),
      apiKey: root.querySelector('#vision-key').value,
      model: val('vision-model'),
    },
  };
}

export async function render(container, store) {
  const cfg = mergeConfig(loadConfig(store));
  const storageError = store.getState().storageError;

  container.innerHTML = `
    <section class="view">
      <h1>设置</h1>
      <p class="view-desc">本页配置视觉模型（Vision）：保存后，新导入的图会自动标注。「测试连接」可选，连不上也能保存。</p>
      ${storageError ? `<p class="storage-error" id="storage-warning">${STORAGE_UNAVAILABLE}</p>` : ''}
      <div class="form-group">
        <div class="field-head"><h2>Vision 视觉模型</h2>${helpBtn('vision', '视觉模型配置说明')}</div>
        ${helpBody('vision', VISION_HELP)}
        ${A1_GUIDE}
        ${VISION_FIELDS.map(([id, label]) => fieldRow(id, label)).join('\n')}
      </div>
      <div class="actions">
        <button id="btn-save" type="button">保存</button>
        <button id="btn-test-vision" type="button">测试 Vision 连接</button>
      </div>
      <p id="conn-status" role="status" aria-live="polite"></p>
      ${dataSafetyHtml(store)}
      <div class="form-group" id="feedback-group">
        <div class="field-head"><h2>问题反馈</h2></div>
        <div class="actions">
          <button id="btn-export-log" type="button">导出日志</button>
        </div>
        <div class="section-row"><span>反馈</span><a id="settings-issues" href="${ISSUES_URL}" target="_blank" rel="noopener noreferrer">${ISSUES_LABEL}</a></div>
        <p id="feedback-status" role="status" aria-live="polite"></p>
      </div>
      <div class="form-group" id="about-group">
        <div class="field-head"><h2>关于与支持</h2></div>
        <div class="section-row"><span>版本</span><span id="settings-version">当前 v${APP_VERSION}</span></div>
      </div>
    </section>`;

  const setVal = (id, v) => { container.querySelector(`#${id}`).value = v ?? ''; };
  setVal('vision-baseurl', cfg.vision.baseUrl);
  setVal('vision-key', cfg.vision.apiKey);
  setVal('vision-model', cfg.vision.model);

  const status = container.querySelector('#conn-status');
  const setStatus = (text) => { status.textContent = text; };
  const clearErrors = () => {
    for (const el of container.querySelectorAll('.field-error')) el.textContent = '';
  };
  const showErrors = (errors) => {
    for (const [field, msg] of Object.entries(errors)) {
      const el = container.querySelector(`#err-${field}`);
      if (el) el.textContent = msg;
    }
  };
  // key 恒明文显示（有意设计：便于用户当场核对。不做掩码，不做 focus 切换；focus 监听保留仅为兼容旧习惯，行为恒为 text）
  const showKeyPlain = () => {
    container.querySelector('#vision-key').type = 'text';
  };
  container.querySelector('#vision-key').addEventListener('focus', (ev) => { ev.target.type = 'text'; });
  showKeyPlain();

  const readCfg = () => readForm(container);
  const boundFetch = (...args) => globalThis.fetch(...args);

  container.querySelector('#btn-save').addEventListener('click', async () => {
    clearErrors();
    const cfg = readCfg();
    const { ok, errors } = validateConfig(cfg);
    if (!ok) {
      setStatus('');
      showErrors(errors);
      return;
    }
    try {
      await saveConfig(store, cfg);
      showKeyPlain();
      setStatus('已保存');
    } catch {
      setStatus(STORAGE_UNAVAILABLE);
    }
  });

  container.querySelector('#btn-test-vision').addEventListener('click', async () => {
    clearErrors();
    const result = await testVision(readCfg().vision, boundFetch);
    if (!result.ok) setStatus(`连接失败：${result.error}`);
    else if (result.warn) setStatus(`连接成功 · ${result.warn}`); // warn 分支文案逐字不动（e2e 逐字断言面）
    else setStatus(`连接成功（耗时 ${result.ms} ms）`); // B34 §2.6/U3：成功且无 warn ⇒ 附连接耗时读数
  });

  // B74 导出日志链（设计 §1.11 行为面 · 日志机制见 `src/services/requestLog.js`）：不读库 ⇒ 不受 storageError 阻塞；
  // 只有落盘失败才报「导出失败：…」，空日志照常导出并报 0 条（不拦、不静默）。
  container.querySelector('#btn-export-log').addEventListener('click', async () => {
    const feedbackStatus = container.querySelector('#feedback-status');
    try {
      const log = exportRequestLog({ appVersion: APP_VERSION });
      const saved = await saveTextToDevice(log.name, log.text);
      feedbackStatus.textContent = `已导出 ${log.count} 条请求日志（${saved.fileName}）`;
    } catch (err) {
      feedbackStatus.textContent = `导出失败：${err?.message ?? err}`; // 不谎报成功
    }
  });

  bindHelp(container); // render 期逐钮绑定（B14 设计 1.2：随 DOM 回收，无跨渲泄漏）
  bindDataSafety(container, store); // B26：数据安全区三链绑定（同上回收语义）
}
