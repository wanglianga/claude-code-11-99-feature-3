import type { ShelterState } from './types';

/**
 * 虚构演示数据，严格对应题目示例：
 * - A 房 6 床，有无障碍设施；B 房 6 床，普通房，已有 2 人实际入住（王芳与女儿）
 * - 李强一家 4 人住 A 房，不需无障碍，已同意返所换房（稍后将暂离至 18:00）
 * - 赵敏一家 3 人需要无障碍，已到达待安置
 * - 陈伟 2 人不同意共房、吴磊一家 3 人，用于演示共房同意与并发分房
 * - 人员级关怀核查：家庭成员、两名现场核查员、家属约定联系方式、一条昨天的旧目击
 */
export function seedState(): ShelterState {
  const virtualNow = new Date('2026-11-26T15:00:00').getTime();
  const yesterdayLobby = new Date('2026-11-25T20:10:00').getTime();
  return {
    version: 1,
    virtualNow,
    rooms: [
      { id: 'room-A', name: 'A', capacity: 6, accessible: true, status: 'open' },
      { id: 'room-B', name: 'B', capacity: 6, accessible: false, status: 'open' },
    ],
    families: [
      {
        id: 'fam-wang',
        name: '王芳与女儿',
        size: 2,
        needsAccessible: false,
        coRoomConsent: true,
        consentRoomChange: true,
        status: 'checked_in',
        currentRoomId: 'room-B',
        contactName: '王兰',
        contactRelation: '妹妹（约定联系人）',
        contactChannel: 'phone',
        contactPhone: '135****2046',
      },
      {
        id: 'fam-li',
        name: '李强一家',
        size: 4,
        needsAccessible: false,
        coRoomConsent: true,
        consentRoomChange: true,
        status: 'checked_in',
        currentRoomId: 'room-A',
        contactName: '李建国',
        contactRelation: '父亲（家庭约定联系人）',
        contactChannel: 'phone',
        contactPhone: '139****1122',
      },
      {
        id: 'fam-zhao',
        name: '赵敏一家',
        size: 3,
        needsAccessible: true,
        coRoomConsent: true,
        consentRoomChange: false,
        status: 'registered',
      },
      {
        id: 'fam-chen',
        name: '陈伟',
        size: 2,
        needsAccessible: false,
        coRoomConsent: false,
        consentRoomChange: false,
        status: 'registered',
        contactName: '陈芸',
        contactRelation: '姐姐',
        contactChannel: 'phone',
        contactPhone: '136****7788',
      },
      {
        id: 'fam-wu',
        name: '吴磊一家',
        size: 3,
        needsAccessible: false,
        coRoomConsent: true,
        consentRoomChange: true,
        status: 'registered',
      },
    ],
    people: [
      { id: 'p-wang-fang', familyId: 'fam-wang', name: '王芳', isFamilyContact: true, note: '母亲' },
      { id: 'p-wang-yu', familyId: 'fam-wang', name: '王小雨', note: '女儿，12 岁' },
      { id: 'p-li-qiang', familyId: 'fam-li', name: '李强', note: '户主' },
      { id: 'p-li-min', familyId: 'fam-li', name: '刘敏', note: '妻子' },
      { id: 'p-li-lei', familyId: 'fam-li', name: '李磊', note: '儿子，10 岁' },
      { id: 'p-li-na', familyId: 'fam-li', name: '李娜', note: '女儿，7 岁' },
      { id: 'p-zhao-min', familyId: 'fam-zhao', name: '赵敏' },
      { id: 'p-zhao-1', familyId: 'fam-zhao', name: '赵母', note: '需无障碍同行' },
      { id: 'p-zhao-2', familyId: 'fam-zhao', name: '赵小童' },
      { id: 'p-chen-wei', familyId: 'fam-chen', name: '陈伟' },
      { id: 'p-chen-you', familyId: 'fam-chen', name: '陈友' },
      { id: 'p-wu-lei', familyId: 'fam-wu', name: '吴磊' },
      { id: 'p-wu-1', familyId: 'fam-wu', name: '吴妻' },
      { id: 'p-wu-2', familyId: 'fam-wu', name: '吴小宝' },
    ],
    inspectors: [
      { id: 'insp-chen', name: '核查员小陈', otherRequests: ['302 房委托代取药品 1 件'] },
      { id: 'insp-zhou', name: '核查员小周', otherRequests: ['陪同一户新住户辨认餐厅路线'] },
    ],
    assignments: [
      {
        id: 'as-wang',
        familyId: 'fam-wang',
        roomId: 'room-B',
        beds: 2,
        kind: 'checkin',
        status: 'active',
        createdAt: virtualNow - 3 * 3600_000,
        confirmedAt: virtualNow - 3 * 3600_000,
      },
      {
        id: 'as-li',
        familyId: 'fam-li',
        roomId: 'room-A',
        beds: 4,
        kind: 'checkin',
        status: 'active',
        createdAt: virtualNow - 2 * 3600_000,
        confirmedAt: virtualNow - 2 * 3600_000,
      },
    ],
    promises: [],
    contactTasks: [],
    careCases: [],
    contactAttempts: [],
    searchTasks: [],
    sightings: [
      {
        id: 'sight-old-li',
        personId: 'p-li-qiang',
        locationId: 'lobby',
        locationName: '一楼大厅',
        observedAt: yesterdayLobby,
        recordedAt: yesterdayLobby + 20 * 60_000,
        source: '夜班前台目击补录',
        note: '昨晚 20:10 曾在大厅接水（旧记录）',
      },
    ],
    receipts: [
      {
        seq: 1,
        id: 'R1',
        at: virtualNow,
        kind: 'seed',
        actor: '系统',
        summary: '演示数据已就绪（虚构家庭与房间，全部数据仅保存在本浏览器）',
        lines: [
          'A 房 6 床（无障碍）；B 房 6 床（普通房）',
          '王芳与女儿 2 人在住 B 房；李强一家 4 人在住 A 房（不需无障碍，已同意返所换房）',
          '赵敏一家 3 人需无障碍，等待安置；陈伟 2 人未同意共房；吴磊一家 3 人等待安置',
          '关怀核查：2 名现场核查员；李强有一条昨晚大厅旧目击（不能证明今天已找到）',
          '演示时间 15:00，可用右上角按钮推进时间',
        ],
      },
    ],
    pending: [],
    commandLog: [],
    seqCounter: 1,
    caseSeq: 0,
  };
}
