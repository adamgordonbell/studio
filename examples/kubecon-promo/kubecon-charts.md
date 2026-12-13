VIDEO host.mp4 cuts=host.cuts
OUTPUT 4k

// kubecon-promo.md with animated charts (docs/charts.md): the same take, cut and camera, plus three charts on the
// spoken words. A line chart beside the head (the race times, Malcolm highlighted on "consistently"), a full light
// card of columns (Kubernetes in production, the latest year on "coaching"), and bars beside the head (the coach's
// deploys, the latest month on "built"). The numbers are illustrative. Only the native engine (the default) draws
// charts.

> captions off
> camera slowZoom amount=0.15 breathe=off

Hey, **every September I race my friend Malcolm in a trail race and every year consistently he has beat me.**
> [1]: chart line "Year | Adam | Malcolm / 2019 | 2:58 | 2:49 / 2020 | 2:55 | 2:47 / 2021 | 2:51 | 2:45 / 2022 | 2:49 | 2:41 / 2023 | 2:46 | 2:40 / 2024 | 2:43 | 2:37" time=h:mm title="Trail race finish times" sub="Lower is faster" highlight=Malcolm at=consistently pad=-0.1,0.3

So last year I built an AI running coach.

It **runs on Kubernetes and K agent and it's been coaching me for over a year** and my hope was I would finally beat him.
> [1]: chart bar "2019=78% / 2020=83% / 2021=88% / 2022=90% / 2023=91% / 2024=93%" dir=columns place=full theme=light accent=#2F6FE4 title="Teams running Kubernetes in production" sub="Share of survey respondents, illustrative" highlight=2024 at=coaching pad=-0.1,0.25

**I'm** Adam Gordon-Bell, I work for Pulumi, **I'll be at KubeCon and I'll be talking about this agent, how I built it,** and **if I finally beat Malcolm** at the race. **Come** find out, come see me in Salt Lake City and say hi.
> [1]: camera static
> [2]: chart bar "Jan=4 / Apr=11 / Jul=19 / Oct=32" title="Coach deploys a month" sub="Merges to main that shipped" highlight=Oct at=built pad=-0.1,0.3
> [4]: camera static zoom=1.15 origin="50% 35%" pad=-0.03
