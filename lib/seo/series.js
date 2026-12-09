'use strict';
// 🎞️ 「暂无片源」页上的「同系列本站能看」—— 人工核对过的系列表(2026-12-09 起)
//
// 为什么要人工:资源站给这类老片填的片名 / 年份 / 演员常常是错的(只叫「零女特警」、标 2012、演员抄别的集,
//   其实是 1999 年的《最后的命令》),按片名 + 年份自动对,不是对不上就是对错;伦理分类本来也不进 SEO 片库(match.js BLOCK_RE)。
// 核对方法(加新条目照这个来):视频实际时长 ≈ TMDB 片长、海报是同一张(封面上的日文副标题 / 主演)、简介里写的第几部。
// 只在 404 页上列 片名 + 年份 + /?play= 链接(nofollow、不放海报),页面照旧 404 + noindex —— 不让搜索引擎多收任何伦理内容。
// play = 资源站上的片名原文(SPA 的 ?play= 先按名字完全相等认,见 public/index.html tryOpenDeepLink)。
const SERIES = [
    {
        // 零课女警(Zero Woman)系列:Yandex 上搜《零女特警2》(TMDB 44980,1995)来的人最多,第 2 部哪个资源站都没有
        movies: [62852, 31055, 44980, 123835, 44985, 123837, 44981, 44983, 123842, 118285],
        have: [
            { id: 62852, name: '零课女警和红手铐', year: 1974, play: '零课女警和红手铐' },        // 87 分 ≈ TMDB 88
            { id: 123837, name: '零女特警：消失的记忆', year: 1997, play: '零女特警：消失的记忆' }, // 81 分 ≈ 79,副标题 Zero Woman 5
            { id: 44983, name: '零女特警：最后的命令', year: 1999, play: '零女特警' },              // 封面印着「最後の指令 小野砂織主演」
            { id: 118285, name: '零女特警之欲望的代价', year: 2007, play: '赤裸特工女之欲望的代价' }, // 73 分 = 73,封面 Zero Woman R
        ],
    },
];

const byMovie = new Map();
for (const s of SERIES) for (const id of s.movies) byMovie.set(id, s);

// 这一部(type/id)→ { self, items } 或 null(不在表里)
//   self:这部本站其实有,只是资源站叫别的名字;items:同系列别的本站能看的(按表里的顺序 = 年份)
function seriesFor(type, id) {
    if (type !== 'movie') return null;
    const s = byMovie.get(Number(id));
    if (!s) return null;
    const self = s.have.find((x) => x.id === Number(id)) || null;
    return { self, items: s.have.filter((x) => x !== self) };
}

module.exports = { seriesFor, SERIES };
