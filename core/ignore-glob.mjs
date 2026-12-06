/**
 * 极简 gitignore 风格匹配器（零依赖）
 *
 * 支持：
 *   - `**` 跨目录、`*` 单层、`?` 单字符
 *   - `!pattern` 排除（后写的规则覆盖先写的，与 gitignore 一致）
 *   - 以 `/` 开头锚定仓库根；不含 `/` 的模式匹配任意层级的同名文件
 *   - 以 `/` 结尾表示目录，等价于 `dir/**`
 *   - `#` 开头为注释
 *
 * 不支持的：转义字符、字符组 `[a-z]`、`{}` 展开。够用即可，不追求完整实现。
 */

const ESC = /[.+^${}()|[\]\\]/g;

function escapeChar(c) {
  return c.replace(ESC, '\\$&');
}

function bodyToRe(pattern) {
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += escapeChar(c);
    }
  }
  return out;
}

/** 把一行规则编译成 { negate, re }，注释或空行返回 null */
export function compile(pattern) {
  let p = String(pattern || '').trim();
  if (!p || p.startsWith('#')) return null;

  const negate = p.startsWith('!');
  if (negate) p = p.slice(1).trim();
  if (!p) return null;

  // 目录规则：dir/ 等价于 dir/**
  if (p.endsWith('/')) p = p.replace(/\/+$/, '') + '/**';

  const anchored = p.startsWith('/') || p.includes('/');
  p = p.replace(/^\/+/, '');

  const body = bodyToRe(p);
  const prefix = anchored ? '' : '(?:.*/)?';
  return { negate, re: new RegExp('^' + prefix + body + '$', 'i') };
}

/**
 * 生成匹配函数：传入一组规则，返回 path => boolean
 * 规则按书写顺序生效，最后一条命中的规则决定结果（gitignore 语义）
 */
export function createMatcher(patterns = []) {
  const rules = patterns.map(compile).filter(Boolean);
  return function match(path) {
    const target = String(path || '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '');
    let hit = false;
    for (const rule of rules) {
      if (rule.re.test(target)) hit = !rule.negate;
    }
    return hit;
  };
}
