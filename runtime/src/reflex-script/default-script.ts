/**
 * `v0`: the factory baseline of the 4 Hz script layer — everything stage 3C / 3E taught on the real game, in one readable script.
 *
 * Contract (see `types.ts`): two global functions, no imports. `reflex(snap, mem)` is evaluated every ~250 ms while a plan runs or
 * while the thinking layer is still writing the next one; it returns `null` (hands off) or one whitelisted action that pre-empts the
 * plan. `dmn(snap, mem)` is evaluated when nothing is going on and `reflex` had nothing to say. `mem` is a small JSON bag that lives
 * for one generation.
 */
export const DEFAULT_SCRIPT_V0 = String.raw`// v0 出厂基线：4Hz 反射 + 空闲期意图惯性。纯函数，只读 snap，只写 mem，返回白名单动作或 null。
var DIRS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
var VEC = { N: [0, -1], NE: [0.7071, -0.7071], E: [1, 0], SE: [0.7071, 0.7071], S: [0, 1], SW: [-0.7071, 0.7071], W: [-1, 0], NW: [-0.7071, -0.7071] };
var SAFE_DRESS = 7.5;   // 包扎前必须拉开到的距离（桥端 peel_retreat 对流血角色在 7.5 格收尾）

function hyp(a, b) { return Math.sqrt(a * a + b * b); }

// 真正的威胁：没隔墙、且盯着人或贴得很近（休眠远处的怪不算）
function threatsOf(snap) {
  var out = [];
  for (var i = 0; i < snap.zombies.length; i++) {
    var z = snap.zombies[i];
    if (z.walled) continue;
    if (z.targetPlayer || z.dist < 3.5) out.push(z);
  }
  return out;
}
function nearestOf(list) {
  var d = 99;
  for (var i = 0; i < list.length; i++) if (list[i].dist < d) d = list[i].dist;
  return d;
}
function standingOf(list) {
  var out = [];
  for (var i = 0; i < list.length; i++) if (!list[i].down && !list[i].crawling) out.push(list[i]);
  return out;
}
// 站桩/交互时身边的怪：没隔墙、没倒地；盯着人的 4.5 格内算，没盯着的 3.5 格内也算（背对僵尸翻柜子会被一口咬住）
function deskThreat(snap) {
  for (var i = 0; i < snap.zombies.length; i++) {
    var z = snap.zombies[i];
    if (z.walled || z.down || z.crawling) continue;
    if (z.targetPlayer ? z.dist <= 4.5 : z.dist <= 3.5) return z;
  }
  return null;
}

function sectorScore(s) {
  var open = Math.min(s.clearDist, 14);
  var pen = s.zombies * 6 + (s.nearestZombie < 6 ? 6 : 0);
  var hard = s.clearDist < 3 ? 4 : 0;
  return open - pen - hard;
}
function angleBetween(dir, dx, dy) {
  var v = VEC[dir];
  var l = hyp(dx, dy);
  if (l < 0.001) return 0;
  var c = (v[0] * dx + v[1] * dy) / l;
  return Math.acos(Math.max(-1, Math.min(1, c))) * 180 / Math.PI;
}
// 威胁重心的反方向越吻合越好：甩怪往怪的反面开阔处走
function awayFrom(snap, list) {
  var cx = 0, cy = 0;
  for (var i = 0; i < list.length; i++) { cx += list[i].dx; cy += list[i].dy; }
  return [-cx / Math.max(1, list.length), -cy / Math.max(1, list.length)];
}
// 最开阔、没怪的方向；avoid 里的方向（及其紧邻扇区）不选
function openDir(snap, opts) {
  opts = opts || {};
  var best = null, bestScore = -999;
  var away = opts.away || null;
  for (var i = 0; i < DIRS.length; i++) {
    var dir = DIRS[i];
    var s = snap.sectors[dir];
    if (s.clearDist < (opts.minClear || 4)) continue;
    if (opts.avoid && opts.avoid.indexOf(dir) >= 0) continue;
    var score = sectorScore(s);
    if (away && (away[0] !== 0 || away[1] !== 0)) score += (180 - angleBetween(dir, away[0], away[1])) / (opts.drift ? 60 : 30);   // 巡视时背离怪只是顺带的倾向，不压过顺着意图走
    if (opts.calm && wedgeBlocked(snap, dir)) continue;   // 巡视：12 格 / 45° 内有怪、或扇区 14 格内有怪的方向宁可不走
    if (opts.prefer && opts.drift && VEC[opts.prefer]) {
      var pa = angleBetween(dir, VEC[opts.prefer][0], VEC[opts.prefer][1]);
      score += pa >= 120 ? -10 : pa <= 50 ? 6 - pa / 15 : 0;   // 顺着意图加分，掉头（夹角 >= 120°）重罚
    } else if (opts.prefer && opts.prefer === dir) score += 3;
    if (score > bestScore) { bestScore = score; best = dir; }
  }
  return best === null ? null : { dir: best, score: bestScore, clear: snap.sectors[best].clearDist };
}
function coneDirs(dir) {   // 一个方向及其左右相邻扇区
  var i = DIRS.indexOf(dir);
  if (i < 0) return [];
  return [DIRS[(i + 7) % 8], dir, DIRS[(i + 1) % 8]];
}

// 甩怪：室外沿最开阔且没怪的反方向；室内不指定方向，让小脑自己找出口。已经在撤时沿用原方向，避免每个 tick 改向。
// 撤退方向被堵死：前方扇区离障碍不到 4 格、有怪贴在 5 格内，或 6 格内有怪落在方向 45° 内（逼近的怪不能再沿用旧方向）
function peelBlocked(snap, dir) {
  var s = snap.sectors[dir];
  if (s && (s.clearDist < 4 || s.nearestZombie < 5)) return true;
  for (var i = 0; i < snap.zombies.length; i++) {
    var z = snap.zombies[i];
    if (z.walled || z.down || z.dist > 6) continue;
    if (angleBetween(dir, z.dx, z.dy) <= 45) return true;
  }
  return false;
}
function peel(snap, mem, list) {
  var action = { type: "combat", stance: "peel_retreat" };
  if (snap.bodyOrder === "combat/peel_retreat" && mem.peelDir) {
    // 沿用旧方向以免每个 tick 改向；但旧方向前面已有怪或障碍时重新选（每 1.5 秒最多换一次，免得来回抖）
    if (!peelBlocked(snap, mem.peelDir) || snap.t - (mem.peelPickT || 0) < 1500) {
      action.dir = mem.peelDir;
      return action;
    }
    mem.peelDir = null;
  }
  mem.peelDir = null;
  if (!snap.indoors) {
    var pick = openDir(snap, { away: awayFrom(snap, list), minClear: 6 });
    if (pick && pick.score >= 4) { action.dir = pick.dir; mem.peelDir = pick.dir; mem.peelPickT = snap.t; }
  }
  return action;
}

// 一次撤退结束算一轮；周围清静了就清零
function track(snap, mem) {
  if (snap.planKind !== "idle" && snap.planKind !== "waiting_plan") {
    // 主计划在跑：记下它的方向，计划一结束空闲巡视顺着这个方向惯性推进，不掉头
    mem.leg = null;
    mem.planDir = snap.heading || (VEC[snap.planTarget] ? snap.planTarget : mem.planDir);
  }
  var peeling = snap.bodyOrder === "combat/peel_retreat";
  if (mem.wasPeeling && !peeling) mem.peels = (mem.peels || 0) + 1;
  mem.wasPeeling = peeling;
  if (!peeling) mem.peelDir = null;
  if (snap.zombies.length === 0 && !peeling) mem.peels = 0;
}

function reflex(snap, mem) {
  track(snap, mem);
  var threats = threatsOf(snap);
  var near = nearestOf(threats);
  var stand = standingOf(threats);
  var healthy = snap.hp >= 60 && snap.endurance >= 0.35;
  // 能打才打：困得举不起武器（疲劳 >= 0.6）、喘不上气（耐力 < 0.35）、背着超重，都只拉开不迎战
  var engageOk = healthy && snap.fatigue < 0.6 && !snap.overweight;
  var armed = !snap.weaponBroken || snap.hasSpareWeapon;

  // 0. 站桩交互（翻柜子/存物/看书/洗衣/制作/睡觉）时背后有怪：先拉距，绝不背对僵尸翻箱。
  //    关门、翻窗、包扎、等待不在此列（各自有专门规则），正在包扎/换武也不打断。
  var deskStance = snap.planStance === "" || snap.planStance === "loot_nearby" || snap.planStance === "store_loot" || snap.planStance === "interact" || snap.planStance === "craft" || snap.planStance === "sleep";
  var busyShort = snap.busy && (snap.bleeding > 0 || (snap.weaponBroken && snap.hasSpareWeapon));
  if (((snap.planKind === "interact" && deskStance) || (snap.busy && snap.planKind === "waiting_plan")) && !busyShort && deskThreat(snap)) return peel(snap, mem, threats);
  if (snap.busy) return null;                               // 正在包扎/换武：别打断（驱动层自己遇咬会收手）

  // 1. 流血且有绷带：先拉开再包，绝不贪刀
  if (snap.bleeding > 0 && snap.hasBandage) {
    var dressNow = near >= SAFE_DRESS || ((mem.peels || 0) >= 3 && near >= 2.5);
    if (dressNow && snap.onStairs) {
      // 楼梯斜坡上游戏会直接取消 ISApplyBandage，原地返回 bandage 只会把正在下楼梯的导航切停、反复挪不开：放行导航，有怪逼近就撤
      if (threats.length > 0 && near < SAFE_DRESS) return peel(snap, mem, threats);
      return null;
    }
    if (near >= SAFE_DRESS) { mem.peels = 0; return { type: "bandage" }; }
    if ((mem.peels || 0) >= 3 && near >= 2.5) return { type: "bandage" };   // 追兵一直跟着：贴身以外的距离也要包
    return peel(snap, mem, threats);
  }

  // 1b. 流血但没有敷料、也没有能撕的布：身边有威胁就只能脱身（桥端对流血角色会熔断 clear_pocket，绝不落到清口袋那几条）
  if (snap.bleeding > 0 && !snap.hasBandage && threats.length > 0) return peel(snap, mem, threats);

  // 2. 武器坏了且有备用近战武器：趁怪都倒地或拉开距离的空档换上（没有威胁时，计划自己的战斗步骤开打前会换，不用抢占）
  if (snap.weaponBroken && snap.hasSpareWeapon && (threats.length > 0 || snap.planKind === "waiting_plan" || snap.planKind === "idle")) {
    if (threats.length === 0 || near >= 6 || (stand.length === 0 && near >= 2.5) || ((mem.peels || 0) >= 3 && near >= 2.5)) return { type: "equip_spare" };
    return peel(snap, mem, threats);
  }

  // 2b. 提前控距：不在打的时候，3 只以上站立怪进了 5.5 格、或室内 2 只进了 4 格，就先拉开，不等贴到 1 格再躲
  if (snap.planKind !== "combat") {
    var crowd = 0;
    var tight = 0;
    for (var c = 0; c < snap.zombies.length; c++) {
      var zc = snap.zombies[c];
      if (zc.walled || zc.down || zc.crawling) continue;
      if (zc.dist <= 5.5) crowd++;
      if (zc.dist <= 4) tight++;
    }
    if (crowd >= 3 || (snap.indoors && tight >= 2)) return peel(snap, mem, threats);
  }

  // 3. 导航途中前方扇区有怪群（含休眠的）或贴脸怪：中断，转向安全方向，或健康持械时交战
  if (snap.planKind === "navigate" && snap.zombiesAhead > 0) {
    var ahead = [];
    for (var i = 0; i < snap.zombies.length; i++) {
      var z = snap.zombies[i];
      if (z.walled || z.dist > 6) continue;
      var v = VEC[snap.heading || snap.planTarget] || null;
      if (v && (z.dx * v[0] + z.dy * v[1]) / Math.max(0.01, z.dist) >= 0.64) ahead.push(z);
    }
    var aheadNear = nearestOf(ahead);
    if (ahead.length >= 2 || aheadNear < 2.2) {
      if (ahead.length === 1 && engageOk && armed && ahead[0].targetPlayer) return { type: "combat", stance: "clear_pocket" };
      var pick = openDir(snap, { avoid: coneDirs(snap.heading || snap.planTarget), away: awayFrom(snap, ahead), minClear: 6 });
      if (pick) return { type: "navigate", mode: "head", dir: pick.dir, dist: 12, run: true };
      return peel(snap, mem, ahead);
    }
  }

  // 4. 低耐力遇活跃怪：脱战，不硬刚
  if (snap.endurance < 0.25 && threats.length > 0 && near < 6) return peel(snap, mem, threats);

  // 5. 思考空档（等新计划）遇活跃可达怪：1-2 只满血持械就清口袋，多怪/低耐力/无械就甩开
  if (snap.planKind === "waiting_plan" || snap.planKind === "idle") {
    var live = [];
    for (var j = 0; j < threats.length; j++) if (!threats[j].down && !threats[j].crawling && (threats[j].dist <= 9)) live.push(threats[j]);
    var fallenNear = threats.length > live.length && near < 3;
    if (live.length > 0 || fallenNear) {
      if (live.length <= 2 && engageOk && armed && snap.bleeding === 0) return { type: "combat", stance: "clear_pocket" };
      return peel(snap, mem, threats);
    }
  }
  return null;
}

// ---- 空闲期 DMN：室内按需翻找/整理/歇息；室外沿最开阔的安全扇区 9-12 格平滑巡视 ----
function dmn(snap, mem) {
  var hint = snap.dmnHint;
  if (hint === "stand_still") return { type: "idle" };
  if (snap.indoors) {
    if (snap.endurance < 0.25 || (hint === "sit_rest" && snap.endurance < 0.35)) return { type: "dmn_rest" };
    if (hint === "loot_more") return { type: "dmn_loot" };
    return { type: "dmn_tidy" };
  }
  return drift(snap, mem);
}

function legAction(leg) {
  return { type: "navigate", mode: "head", dir: leg.dir, dist: leg.dist, run: false };
}
function wedgeBlocked(snap, dir) {
  // 12 格 / 45° 内有怪，或这个方向的扇区里 14 格内有怪：这一段不走（怪醒了会拉仇恨）
  for (var i = 0; i < snap.zombies.length; i++) {
    var z = snap.zombies[i];
    if (z.walled || z.dist > 12) continue;
    if (angleBetween(dir, z.dx, z.dy) <= 45.5) return true;   // 45°（留一点浮点余量）
  }
  var s = snap.sectors[dir];
  return !!(s && s.zombies > 0 && s.nearestZombie < 14);
}

function drift(snap, mem) {
  // 卡住的判断用时间：2.5 秒几乎没挪窝就放弃这一段
  if (mem.px === undefined || hyp(snap.x - mem.px, snap.y - mem.py) >= 0.3) { mem.px = snap.x; mem.py = snap.y; mem.pt = snap.t; }
  var leg = mem.leg;
  if (leg) {
    var walked = hyp(snap.x - leg.x, snap.y - leg.y);
    if (walked >= leg.dist - 0.8 || snap.t - mem.pt > 2500 || snap.t - leg.t > 45000 || wedgeBlocked(snap, leg.dir)) {
      mem.lastDir = leg.dir;
      mem.round = (mem.round || 0) + 1;
      mem.leg = null;
      leg = null;
    } else return legAction(leg);
  }
  if (!mem.ax || hyp(snap.x - mem.ax, snap.y - mem.ay) > 14) { mem.ax = snap.x; mem.ay = snap.y; }
  var round = mem.round || 0;
  var nearList = [];
  for (var i = 0; i < snap.zombies.length; i++) if (!snap.zombies[i].walled && snap.zombies[i].dist <= 16) nearList.push(snap.zombies[i]);
  var near = nearList.length;
  // 当前意图方向（刚走完的计划方向）优先于陈年的上一段方向；反方向重罚，免得图一结束就掉头拉锯
  var intent = mem.planDir || snap.heading || mem.lastDir || null;
  var away = near > 0 ? awayFrom(snap, nearList) : null;
  // 先找有 8 格以上余地、扇区里没怪的方向，再退到 4 格；实在每个扇区都有怪，才在远离怪的方向上走一小步
  var pick = openDir(snap, { minClear: 8, prefer: intent, drift: true, calm: true, away: away })
    || openDir(snap, { minClear: 4, prefer: intent, drift: true, calm: true, away: away })
    || (near > 0 ? openDir(snap, { minClear: 4, prefer: intent, drift: true, away: away }) : null);
  var dir, dist;
  if (pick) {
    dir = pick.dir;
    mem.planDir = null;   // 意图已经落进这一段，下一段由 lastDir / heading 接着
    // 16 格内有怪：只走 4-6 格，背着怪；一个怪也没有才放开走 9-10 格
    var wanted = near > 0 ? 4 + (round % 3) : 9 + (round % 2);
    dist = Math.max(3, Math.min(wanted, pick.clear - 1));
  } else {
    // 每个方向都堵死：不傻站，绕着起点慢慢看看，走远了折回起点
    mem.pace = (mem.pace || 0) + 1;
    var back = hyp(snap.x - mem.ax, snap.y - mem.ay);
    if (back >= 4) {
      var best = null, bestAngle = 999;
      for (var k = 0; k < DIRS.length; k++) {
        var a = angleBetween(DIRS[k], mem.ax - snap.x, mem.ay - snap.y);
        if (a < bestAngle) { bestAngle = a; best = DIRS[k]; }
      }
      dir = best;
      dist = Math.min(back, 4.5);
    } else {
      dir = DIRS[(mem.pace * 3) % 8];
      dist = mem.pace % 2 === 0 ? 3 : 4.5;
    }
  }
  mem.leg = { dir: dir, dist: Math.round(dist * 10) / 10, x: snap.x, y: snap.y, t: snap.t };
  return legAction(mem.leg);
}
`;
