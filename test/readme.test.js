const fs = require('fs');
const path = require('path');
const assert = require('assert');

const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
const docPath = path.join(__dirname, '..', 'docs', 'phuket-4d3n.md');
const doc = fs.existsSync(docPath) ? fs.readFileSync(docPath, 'utf8') : '';

function test(name, fn) {
  try {
    fn();
    console.log('PASS ' + name);
  } catch (err) {
    console.error('FAIL ' + name);
    console.error(err.message);
    process.exitCode = 1;
  }
}

function section(title) {
  const re = new RegExp('^## ' + title + '\\s*$', 'm');
  const match = readme.match(re);
  if (!match) return '';
  const start = match.index + match[0].length;
  const rest = readme.slice(start);
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}

function daySection(day) {
  // 两种结构：单套行程用「### 第 N 天」，两套排法（行程A/B）用「#### Day N」。
  // 两套排法时取第一套（行程A）的当天内容。
  const re = new RegExp('^### 第 ' + day + ' 天[^\\n]*$', 'm');
  const match = readme.match(re);
  if (match) {
    const rest = readme.slice(match.index + match[0].length);
    const next = rest.search(/^### /m);
    return next === -1 ? rest : rest.slice(0, next);
  }
  const reAlt = new RegExp('^#### Day ' + day + '[^\\n]*$', 'm');
  const matchAlt = readme.match(reAlt);
  if (!matchAlt) return '';
  const rest = readme.slice(matchAlt.index + matchAlt[0].length);
  const next = rest.search(/^#### /m);
  return next === -1 ? rest : rest.slice(0, next);
}

test('README 包含 4 天逐日行程且每天有上午/下午/晚间', () => {
  for (let d = 1; d <= 4; d++) {
    const body = daySection(d);
    assert.ok(body, '缺少第 ' + d + ' 天小节');
    assert.ok(body.includes('上午'), '第 ' + d + ' 天缺少上午安排');
    assert.ok(body.includes('下午'), '第 ' + d + ' 天缺少下午安排');
    assert.ok(body.includes('晚间'), '第 ' + d + ' 天缺少晚间安排');
  }
});

test('README 包含住宿、交通、预算、行前准备四个独立小节', () => {
  for (const title of ['住宿', '交通', '预算', '行前准备']) {
    assert.ok(section(title).trim().length > 0, '缺少小节：' + title);
  }
});

test('预算分项之和等于总预算且非负', () => {
  const body = section('预算');
  const rows = body.split('\n').filter((line) => line.startsWith('|'));
  const items = {};
  for (const row of rows) {
    const cells = row.split('|').map((c) => c.trim()).filter(Boolean);
    if (cells.length < 2) continue;
    const value = Number(cells[1]);
    if (!Number.isNaN(value)) items[cells[0]] = value;
  }
  const total = items['合计'];
  assert.ok(typeof total === 'number', '缺少合计行');
  const parts = ['机票', '住宿', '餐饮', '交通', '门票与活动'];
  let sum = 0;
  for (const key of parts) {
    assert.ok(typeof items[key] === 'number', '缺少预算分项：' + key);
    assert.ok(items[key] >= 0, '预算分项为负：' + key);
    sum += items[key];
  }
  assert.strictEqual(sum, total, '分项之和 ' + sum + ' 不等于总预算 ' + total);
});

test('逐日行程引用的地点与交通方式在文档内有说明', () => {
  const defined = ['芭东', '卡塔', '卡伦', '普吉镇', '皮皮岛', '机场', 'Grab', 'Bolt', '包车', '一日游'];
  for (let d = 1; d <= 4; d++) {
    const body = daySection(d);
    for (const word of defined) {
      if (body.includes(word)) {
        assert.ok(readme.includes(word), '未定义引用：' + word);
      }
    }
  }
});

test('README 不残留占位符或搜索简报重复段落', () => {
  assert.ok(!/TODO|待补充/.test(readme), '存在占位符');
  assert.ok(!readme.includes('关键词: 普吉岛4天3晚旅游计划'), '残留搜索简报原文');
});

test('README 包含指向 docs/phuket-4d3n.md 的链接', () => {
  assert.ok(readme.includes('docs/phuket-4d3n.md'), '缺少详细行程文档链接');
});

test('README 指向新文档且无旧模板残留', () => {
  assert.ok(readme.includes('docs/phuket-4d3n.md'), '缺少详细行程文档链接');
  assert.ok(!/5天4晚|Day\s*5/.test(readme), 'README 残留旧模板表述');
});

test('详细行程文档包含 Day 1–Day 4 且不含 Day 5', () => {
  assert.ok(doc, 'docs/phuket-4d3n.md 不存在或为空');
  for (let d = 1; d <= 4; d++) {
    assert.ok(new RegExp('^## Day ' + d + '\\b', 'm').test(doc), '缺少 Day ' + d);
  }
  assert.ok(!/Day\s*5|5天4晚/.test(doc), '文档残留 Day 5 或 5天4晚');
});

test('详细行程文档预算按交通/住宿/餐饮/跳岛分项并含货币单位总计', () => {
  const budget = docSection('预算');
  assert.ok(budget.trim().length > 0, '缺少预算小节');
  for (const key of ['交通', '住宿', '餐饮', '跳岛']) {
    assert.ok(new RegExp('\\|\\s*' + key + '\\s*\\|').test(budget), '预算缺少分项：' + key);
  }
  assert.ok(/\|\s*合计\s*\|[^|]*元人民币/.test(budget), '预算缺少带货币单位的总计');
});

test('详细行程文档含交通、跳岛备选与 TDAC 说明', () => {
  const transport = docSection('交通');
  assert.ok(transport.includes('机场') && transport.includes('跳岛'), '交通小节缺少机场或跳岛说明');
  assert.ok(doc.includes('TDAC'), '缺少 TDAC 说明');
  assert.ok(/跳岛|环岛/.test(doc) && /取消|停驶|替代/.test(doc), '缺少跳岛备选或取消方案');
  assert.ok(doc.replace(/\s/g, '').length >= 1500, '正文非空白字符数不足 1500');
});

test('详细行程文档含季节对照、住宿区决策与免签说明', () => {
  const season = docSection('季节与住宿区决策');
  assert.ok(season.trim().length > 0, '缺少季节与住宿区决策小节');
  assert.ok(season.includes('旱季') && season.includes('雨季'), '缺少旱雨季说明');
  for (const area of ['芭东', '卡伦', '普吉镇', '拉威']) {
    assert.ok(season.includes(area), '住宿区对比缺少：' + area);
  }
  assert.ok(doc.includes('免签'), '缺少免签说明');
  assert.ok(doc.includes('检索日期'), '缺少来源与日期标注');
  assert.ok(doc.includes('神仙半岛') && doc.includes('卡伦观景台'), '环岛替代线缺少神仙半岛或卡伦观景台');
});

test('README 含跳岛三选一与雨季风险要点', () => {
  for (const word of ['皮皮岛', '皇帝岛', '珊瑚岛', '斯米兰', '红旗', '季节性开放']) {
    assert.ok(readme.includes(word), 'README 缺少跳岛/雨季要点：' + word);
  }
  assert.ok(readme.includes('docs/phuket-4d3n.md'), '缺少详细行程文档链接');
});

test('详细行程文档含跳岛方案对比、陆线时间轴与雨季替代', () => {
  const plan = docSection('跳岛与陆线方案对比');
  assert.ok(plan.trim().length > 0, '缺少跳岛与陆线方案对比小节');
  for (const word of ['皮皮岛', '皇帝岛', '珊瑚岛', '斯米兰', '查龙寺', '大佛', '卡伦观景台', '神仙半岛', '红旗', '停驶']) {
    assert.ok(plan.includes(word), '方案对比缺少：' + word);
  }
  assert.ok(plan.includes('检索日期'), '方案对比缺少来源日期');
  assert.ok(plan.includes('非官方') || plan.includes('以官方'), '方案对比缺少不确定性说明');
});

test('详细行程文档的跳岛三选一、陆线时间轴与雨季替代表可直接核对', () => {
  const plan = docSection('跳岛与陆线方案对比');
  assert.ok(plan.trim().length > 0, '缺少跳岛与陆线方案对比小节');
  for (const word of ['皮皮岛（Phi Phi）', '皇帝岛 + 珊瑚岛（Racha + Coral）', '斯米兰群岛（Similan）']) {
    assert.ok(plan.includes(word), '三选一决策表缺少：' + word);
  }
  for (const word of ['09:00', '10:40', '12:15', '13:40', '14:50', '17:00', '查龙寺', '大佛', '卡伦观景台', '普吉老城', '神仙半岛']) {
    assert.ok(plan.includes(word), '陆线时间轴缺少：' + word);
  }
  for (const word of ['码头挂红旗', '船班临时停驶', '斯米兰非开放期', '午后强降雨']) {
    assert.ok(plan.includes(word), '雨季替代表缺少：' + word);
  }
  assert.ok(plan.includes('末班船') && plan.includes('以码头'), '末班船时间缺少核验说明');
});

test('README 摘要与详细文档关键结论一致', () => {
  for (const word of ['皮皮岛', '皇帝岛', '珊瑚岛', '斯米兰', '红旗', '季节性开放', '神仙半岛', '查龙寺', '大佛', 'TDAC']) {
    assert.ok(readme.includes(word), 'README 缺少：' + word);
    assert.ok(doc.includes(word), '详细文档缺少：' + word);
  }
  assert.ok(readme.includes('4 天 3 晚') && doc.includes('4 天 3 晚'), '天数表述不一致');
  assert.ok(readme.includes('以官方') || readme.includes('以运营商当日公告为准'), 'README 缺少官方核验提示');
  assert.ok(doc.includes('以官方') && doc.includes('未核到'), '文档缺少官方核验或未核到说明');
});

test('README、详细文档与验收方案的核实日期一致且验收入口有效', () => {
  const verificationPath = path.join(__dirname, '..', 'docs', 'verification-plan.md');
  assert.ok(fs.existsSync(verificationPath), 'docs/verification-plan.md 不存在');
  const verification = fs.readFileSync(verificationPath, 'utf8');
  const date = '信息核实日期：2026-10-06';
  assert.ok(readme.includes(date), 'README 缺少统一核实日期');
  assert.ok(doc.includes(date), '详细文档缺少统一核实日期');
  assert.ok(verification.includes(date), '验收方案缺少统一核实日期');
  assert.ok(readme.includes('[docs/verification-plan.md](docs/verification-plan.md)'), 'README 缺少验收记录入口');
  assert.ok(doc.includes('[验收与来源记录](verification-plan.md)'), '详细文档缺少验收记录入口');
});

test('验收方案包含 CI 四维度映射、测试命令与官方待核验状态', () => {
  const verification = fs.readFileSync(path.join(__dirname, '..', 'docs', 'verification-plan.md'), 'utf8');
  for (const word of ['效果', '性能', '稳定性', '可用性', '内容准确性', '跨文件一致性', '测试覆盖', '文档构建/结构']) {
    assert.ok(verification.includes(word), '验收方案缺少映射项：' + word);
  }
  for (const url of ['https://www.dnp.go.th/', 'https://www.tmd.go.th/', 'https://md.go.th/', 'https://www.tourismthailand.org/', 'https://tdac.immigration.go.th/']) {
    assert.ok(verification.includes(url), '验收方案缺少官方入口：' + url);
  }
  assert.ok(verification.includes('待核验') && verification.includes('访问日期'), '验收方案缺少核验状态或访问日期');
  assert.ok(verification.includes('npm test') && verification.includes('npm run test:e2e'), '验收方案缺少测试命令');
  assert.ok(verification.includes('用例数') && verification.includes('失败') && verification.includes('退出码'), '验收方案缺少结果记录字段');
});

test('README 与详细文档的本地链接和目录锚点有效', () => {
  let checkedLinks = 0;
  let checkedAnchors = 0;
  for (const label of ['README.md', 'docs/phuket-4d3n.md', 'docs/verification-plan.md']) {
    const basePath = path.resolve(__dirname, '..', label);
    const text = fs.readFileSync(basePath, 'utf8');
    const links = [...text.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]).filter((l) => !/^(https?:|mailto:)/.test(l));
    for (const link of links) {
      checkedLinks += 1;
      const [file, anchor] = link.split('#');
      const baseDir = path.dirname(basePath);
      const targetPath = file ? path.resolve(baseDir, file) : basePath;
      assert.ok(
        fs.existsSync(targetPath),
        label + ' 断链：' + link + '（基准目录：' + baseDir + '，解析路径：' + targetPath + '）'
      );
      if (anchor) {
        const targetText = fs.readFileSync(targetPath, 'utf8');
        assert.ok(
          anchorSet(targetText).has(anchor),
          label + ' 锚点不存在：' + link + '（目标文件：' + targetPath + '）'
        );
        checkedAnchors += 1;
      }
    }
  }
  console.log('锚点校验：检查 ' + checkedLinks + ' 个本地链接，' + checkedAnchors + ' 个锚点，全部通过');
});

function anchorSet(text) {
  const slugs = [...text.matchAll(/^#{1,6}\s+(.+?)\s*$/gm)].map((m) =>
    m[1].trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-')
  );
  return new Set(slugs);
}

function docSection(title) {
  const re = new RegExp('^## ' + title + '\\s*$', 'm');
  const match = doc.match(re);
  if (!match) return '';
  const start = match.index + match[0].length;
  const rest = doc.slice(start);
  const next = rest.search(/^## /m);
  return next === -1 ? rest : rest.slice(0, next);
}
