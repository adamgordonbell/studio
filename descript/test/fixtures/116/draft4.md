<!-- markdownlint-disable -->

# Intro

Hello, this is CoRecursive, and I'm Adam Gordon Bell.

Today, I want to dig into what happens when we break through abstraction barriers--when we look past the neat interfaces and see the messy reality underneath. There are real benefits to understanding what's going on behind the scenes, but it comes with its own set of challenges. ~~(reworded)~~.

I was reading this book called Database Internals. About half of it digs into the core challenge of database design: how to spend less time reading and writing to disk. There are all these tricky trade-offs, and honestly, most of the big breakthroughs--like RocksDB--come from finding smarter ways to handle disk I/O for particular type of work load. It's all very tied to how disk, spinning old fashion, and modern SSD disks, how they perform and what they are good at.

But, here's what really surprised me: once you dig into how hard drives work--especially SSDs--it only gets more confusing. The disk interface, the way it presents itself to us, is basically a lie. It's a convenient abstraction, but it doesn't match what's actually happening under the hood in some pretty important ways. Realizing that was a total eye-opener. ~~(reworded)~~.

It’s like realizing the car you’ve been optimizing for years is actually three motorcycles bolted together under a plastic shell — and all your clever tuning is about making the illusion of a car go faster, not the reality underneath.

We're not debugging the real thing--we're debugging its shadow. Abstractions help, but sometimes they trip us up. I had to talk to someone about this and I knew just the person because the craziest abstraction break in my mind was that on AWS,  where a lot of people have their databases. Because in RDS, the disk is actually on another machine. It's actually a network hop away.

## Something starts

> Matt: It is, it's a, it's like a SCSI hard disc where you, where you rip out the SCSI controller and just plug it into the network and say, okay, as long as someone sends a packet, a SCSI looking packet to this, I can read and write a block. It's like bonker stuff. Yeah.

> Adam: Yeah. Because that is often like the bottleneck, unlike so many systems and they just put a network in the middle of it. Right.

> Adam: ... isn't it insane that everybody's using these databases that have a network thing in the middle and oh, it's fast, whatever, everybody does it.

> Matt: I mean, it's, it's, they're pretty good. But yeah, it's not, it's not the same as having a disk.

> Matt: But everything else is virtualized through a file system that's really writing to what it thinks is local storage, but is actually a network blast off an iSCSI packet or whatever.

> Matt: It's actually using behind the scenes racks and racks and racks of disks. Yeah. So, and, and then, you know, you can take the obstruction even further. Those disks, right? They present somewhere like that. Here's a number of cylinders, sectors, whatever, or maybe there are in NVMe and it's like, it looks like an array of RAM, but it's like, that's not really what's happening either.

> Matt: If it's SSD backed, then the SSD has a mapping table between where you say to put the data and where it's actually gonna put the data because it has to do wear leveling. It says you only write over and over and over stuff. I don't wanna keep writing to the same place over and over, over again.

> Matt: I need to keep moving where I'm writing around the physical characteristics of the system in order to not have the boot sector get completely screwed because you keep rewriting whatever you do, you know, some sector like that. And so that's a lie as well. And then, you know, back to your point about how, you know, a traditional database, you write a file and say flush and the operating system says it's good and then you're like, but it isn't, is it?

> Matt: No, because it's, it's not yet been flushed to the disk controller. Oh yeah, it has been flushed. The disk controller. Oh yeah. But the disk controller has a BA, A, a, A A cache. Oh, that's cool. Alright. But it's been written to the drive. Yes. Yeah. No, because the drive has several CPUs on there that are doing some of this, like scheduling of IO and whatever, and they've stored it for now and they're waiting for the disk head to come back round before they actually put it in disk to be faster, you know, when does it actually get to the disk?

> Matt: Just tell me. I almost need to know.

# Something

That's Matt Godbolt. To me, he's the king of pulling back abstractions. When I realized disks are way more complicated than I thought-- metaphorically like discovering my "car" is actually three motorcycles bolted together--Matt was already there. He'd not only figured out the motorcycles, but also noticed that one of them isn't even a motorcycle at all. It's a lawnmower engine running sideways. That's just how curious he is--he can't help but dig into what's really going on underneath. ~~(reworded)~~.

That same curiosity led him to build Compiler Explorer--godbolt.org--a tool that shows you exactly what assembly your code turns into. It pulls back the source code abstraction, just like we did with disks. ~~(reworded)~~.

Matt is pure curiosity in motion. When you talk to him, you can't help but feel energized--it's like grabbing lunch with someone who lives to dig into how things really work. ~~(reworded)~~.

> Matt: I've never stopped to think about why I love this and why I, you know, everyone knows I get excited about it and, you know, my, my eyes light up and, and, uh, curious thing, my, the inside of my nose gets itchy when I'm excited.

> Matt: Um, I mean, I guess there is something about what we do as software engineers that is magical. We can make, uh, we can use magic words to make a computer do something that we couldn't do or to make it do something.

> Matt: Uh, really, you know, the, I, I dunno, sort a list of things, thousands of things that would take you forever. Uh, it just feels powerful and it feels exciting .

> Matt: And that's cool. But also just like the constraints you have in these systems where it's like, well, it's not really supposed to work this way, or it's, it's hard to get it to work at all, but you kind of fight through those constraints. Well, you use the constraints as a positive and kind of come out of it and go like, oh, this is, and when you're down really deep down in the hardware, there's, there's loads of funny little constraints that you can take advantage of.

> Matt: And I think there's just an intellectual, uh, like riddle or solve a puzzle to solve there where you're like, Hey, wait a second, if we use this thing, we can, we've already squared, it's already in the R two register. Don't touch the R two register. We're gonna do something else over here. It feels, I dunno, it feels like you're solving some cool Sudoku puzzle.

> Matt: You get that endorphin rush and it contributes to something that's fun and interesting that you could explain to, I dunno, your mom, and say like, Hey, I've made a game. And she's like, that's nice dear. Right? ... I'm now work in finance and it's definitely very much more, uh, pedestrian in terms of what we're actually doing.

> Matt: But I still get the same excitement about going, Ooh, you know, how ethernet works. We can do this clever thing with it. And that kind of feel.

> Matt: ... and I love.

So that’s today’s show. Matt’s back—if you remember episode 57, which was 5 years ago, Matt talked about pulling things apart and building games.

This time we’re taking that curiosity all the way down to the metal—to where hardware and software blur together. Sometimes, maybe often, I get lost or get out of my depth when talking to Matt. But I always find it inspring. So lets do it. It all starts with console gaming.

## First Game Dev Job at Argonaut (B)

> Matt: Um, so I was at university in 1994 through to 1997, and it, the end, towards the end of 95, beginnings of 96, I started looking for a job and there was this thing called IRC, which is Internet Relay Chat. And I was in one of the many chat rooms and I happened to mention in passing and somebody said, Hey, you should try, you know, apply to where I work.

> Matt: It's a, it's a cool game development place. So I, I did got in and they were like, when can you start? I'm like, well, no, I haven't actually finished university yet. Um, so. I don't think I can start until I've graduated. I said, okay, well how about you come in in the summer, do some work for us, and then come back again once you've graduated?

> Matt: So that was, that was what I did. And so when I joined in 1996, they didn't know what to do with me. Although I had applied for and got a programming job. There wasn't really any intern like work, so I was just a games tester.

Argonaut Games was a small studio tucked away in Edgware, North London. They were the kind of team that mixed hardware and software in ways most studios didn't even try--like when they built the Super FX chip that made real-time 3D possible on the Super Nintendo. ~~(reworded)~~.

> Matt: ... So the, the environment I was working in was a converted car dealership. So it was a very weird, very long, thin building that was designed to have, you know, you could walk in and there were cars that would've been parked down the side in inside.

> Matt: Um, and, um. Uh, yeah, it was, it was essentially what you would imagine that you would get if you took a whole bunch of people who had been programming in their bedrooms when, from when they were like teenagers, 12, 13, 14 upwards. And as soon as they had reached the age where you could legally employ them, you had transported them from their bedroom into this building.

> Matt: And so it was, I mean, and, or, you know, programmers, artists, designers level, uh, uh, creators, um, animators. And so everyone was self-taught. There wasn't really any formal training. There was no software engineer. Various limited software engineering ideas at the time. And it was, yeah, it, it was pretty fast and loose.

> Matt: And so that was a huge, uh, uh, eye-opening experience. ... there was a lot of things going on whose legality were questionable, especially in the evenings once things, once people had gone home once, once the management had gone home.

> Matt: And a lot of, you know, art things had happened under the influence of, uh, of, of various things, alcohol being one of them. I didn't partake in any of that. I was far too naive and, and, and still am really. But, you know, it was a fun environment and it was very much, um, you know, I don't know how to describe it ad hoc and, and, uh, it was a miracle that things got done right.

> Matt: I have no idea how, you know, the management got this ragtag bunch of people. I mean, they were very, very incredibly motivated people. They believed in what they were doing. They knew what they had to do, and they went on and, and, and got it done. And then I think, you know, we, we did pick up software engineering practices as time ticked on.

At the time, the big project at Argonaut was Croc: Legend of the Gobbos for the original PlayStation.

> Matt: So to, to give you some idea, um, yeah, it was like, uh, the Crock Room was a room that had probably 12 people in it, 12, 14 people, something like that. In sort of dotted around there was like the, the animator with the one precious SGI machine that was, that ran the animation software. And so she was like set up with that.

> Matt: Everyone else had, you know, some form of like 486 ish era, uh, DOS computer, um, desks were covered with crap, frankly, you know, anything and everything that was around, uh, you could tell where the animators were and where the artists were because they would have every kind of manga doll or, you know, you know, transformer or it was, you know, like a shrine to the things that they found really interesting and, and, and exciting.

> Matt: And, and it was a real eye-opener for me having sort of come from a very boring background. Um, that, you know, wow, there are people out there that are like arty and I'm used to nerds and these are different, these are nerds in a different way. They're a very different kind of nerd, but they are extremely talented and a very non-overlapping with me until that point.

Croc actually started as a Yoshi game for the Nintendo 64, but after some deal fell through, the dinosaur became a crocodile and the game shifted to PlayStation. Matt's first job? Testing the PlayStation version of Croc. ~~(reworded)~~.

> Matt: That was my first introduction to Argon games, was playing Crock on a PlayStation, uh, through A-V-V-H-S recorder, which was an amazing transformation in the testing ability. If you imagine, you know, like you're playing a game and it crashes and you tell somebody and they're like.

> Matt: What did you do? And you're like, oh, I didn't do anything. It just crashed. And they're like, no, I bet you did something. Oh, no, I didn't do anything. And then so it became an argument and just like you went to the VH, you rewound the tape, right? You went, no, look, you see, I was just standing there, nothing was going on.

> Matt: And then it just froze. 

## From Game Tester to Programmer (C)

That summer, Matt got thrown into the deep end of game development. It was hands-on, unpredictable, and nothing like the tidy process he'd imagined. ~~(reworded)~~.

When Matt came back after college, he wasn't just a tester anymore. His first real programming job was to take that same little green crocodile--who, honestly, looked a lot like Yoshi--and make him run on the PC. ~~(reworded)~~.

> Matt: ... One of the things that we had was a tie in deal with Intel. Um, and they wanted to sort of put us in the, uh, ship the game alongside the motherboards for certain of their new chips, upcoming chips, as like a, a, you know, Hey look, it runs great on. And of course back then, you know, PlayStation was like head and shoulders bit above of what most PCs were doing, or at least, you know, without spending a huge amount of money on these newfangled GPUs of which, you know.

> Matt: How different the world is these days. Um, so they were like, no, no, the CPU is fast enough to do this work being Intel. Um, let's show you them by, by showcasing it. So I was very lucky to be given one of the engineering samples of the then new Pentium two. And so I got to play with this beast, uh, 2, 2 66 megahertz, if I remember right.

> Matt: And we had, you know, uh, if you put a bunch of game developers in a room and, and connect all their computers up, what's the gonna happen? Every lunchtime you're gonna play quake, right. Or doom or anything. And so I was, I, for a short period of time, I was the best quake player in the entirety of the, of Agonal, but only because my framework was four times quicker than everyone else's.

> Matt: And so I, I have no skill. I was, it was just that it was like shooting fish in a barrel, right? They couldn't keep up with me. Uh, that changed pretty quickly. Um, but yeah, so, uh, the, the day in day out was take fairly grotty C code that has been beaten to work in on the PlayStation, along with tons of assembly code that they'd also written for the various, uh, G-P-U-G-P-U like chips that are in there, uh, and port it to, to, um, work in Visual Studio and compile in Visual Studio and then connect it to DirectX, which was this relatively new thing back then.

> Matt: So I, I learned. Far too much about how direct input works. I did the front end. Uh, so I had to deal with all of the keyboard remapping and reading the mouse and the joysticks and all of those things along a bunch of other bits and pieces that were just of bits in between the bits.

## Becoming a Dreamcast Engine Programmer (D)

By then, Matt and Argonaut had grown up. The company finally moved into one office in North London. For the first time, it felt like a real studio--not just a bunch of bedroom coders working in separate rooms. ~~(reworded)~~.

At the same time, the industry was changing fast. PC's were slowly growing in importance and John Carmack and others were proving just how far dedicated 3D tech could go with games like Doom and Quake. Studios started to realize they needed their own in-house engines, not just new code for every project. ~~(reworded)~~.

For Argonaut, this meant trying something new: building a 3D engine called BRender--short for Blazing Render. But then the Dreamcast was about to launch, and a game producer pitched an idea for a new game--and a new engine--built just for Sega's next console. ~~(reworded)~~.


> Matt: And so I was like 22, didn't really know what I was doing. I, again, no formal training in this, but then neither did anybody else. And I, my ears pricked up once because by complete coincidence, the producer of that game was, who was pitching the idea to Seger happened to have a spare, it was the only seat spare in the, in the office.

> Matt: And so he was sat in the same room as the a TL group who were doing technical support for this Brenda product, and then me in the corner doing Crock. Um, and I heard him talking about this new project and I said, oh, I could write an engine. I mean, honestly, the hubris of youth, right? I didn't know what, I didn't know about 3D or Matrix transformations or high performance anything.

> Matt: Right. I was, I was, uh. I'd done a ton of programming as a kid growing up and, you know, it was all in assembly. Up until that point I've sort of learnt sea kind of as a begrudging, I guess I need to learn this thing. So that's my, my background. So I felt I was well positioned and this guy, Nick Clark, his name, gave me the break and said, yeah, sure.

> Matt: And then he threw me in with a couple of other programmers who just finished a Sega Saturn Port of Crock. So we all knew, like we'd all suffered through the same pain of porting Crock to a new platform.

That project became the game Red Dog--the Dreamcast project that gave Matt his first real shot at building a game engine. Before long, he was all in.

Here’s what made the Dreamcast stand out: its graphics pipeline didn’t use a traditional full-screen framebuffer approach. Most systems render each frame of the game into this off-screen framebuffer — a block of memory that stores a color value for every pixel — and once the frame is complete, that buffer is swapped onto the display.

> Matt: ... which you know, is, has for every pixel. It has what color that pixel is stored in memory. And then a typical graphics accelerator draws triangles into that by being given a triangle one. And this is a huge simplification, giving a triangle one at a time. And as it gets that triangle, it goes, okay, well here's the extent of that triangle.

> Matt: I'm just gonna fill in those pixels now. Okay, next triangle. And there may be cues and there may be, you know, other bits and pieces, but broadly that's what's happening. Every time a triangle is drawn, the frame buffer has been updated. And that frame buffer may be the, the shadow, the, the, the back buffer.

> Matt: And then you may switch it around to sort of suddenly go, haha, here's all the things I've just drawn. But that's it. The, the power VR chip that lives inside the, uh, Dreamcast was different. Every time you gave it a triangle, it goes, that's lovely, thank you for this. I will note that down. Uh, and you're like, well, did you draw it?

> Matt: It goes, Nope, but I remember to draw it later.

> Matt: and then at the end, provided you didn't run the graphics unit out of its memory for storing all these extra triangles you're storing ... and it would look through the list of triangles that happen to overlap that 16 by 16 grid, and it would only draw them into a tiny 16 by 16 buffer, which could be in like chip cache, right?

> Matt: Rather than being on the main video memory of the system. It was in a, and it could be done in floating point, because why the heck not, I'm gonna store 32 bits per pixel, or 16 bits per pixel in floating point. I'm gonna render all of them. And when I finished. I've got the perfect 16 by 16 tile that needs to go in the top left hand corner of the frame buffer.

> Matt: And now, and only now do I dither it down to the horrible 16 bit. That is all we can afford to store our screen in. And so then I send it out to screen and I start working on the next one. And so it was this deferred rendering thing. It was fascinating and it had all sorts of hardware bugs and things. It was, it was, it was fun to discover them.

Red Dog looked cleaner because the Dreamcast’s PowerVR chip didn’t render like other consoles. It processed each 16×16 tile in full detail, culling hidden surfaces before shading and only dithering when it wrote the final pixels. By designing his engine around that tile-based approach, Matt unlocked sharper colors, smoother gradients, and an image quality that could actually rival the PS2 — and even the early Xbox.

Once that part was working, the weird hardware bugs started. The game would crash on cold boot. Time to dig in and debug. ~~(reworded)~~.

## Dreamcast Debugging: The Color Trick (F)

Matt needed a way to print debug info before anything else on the system was even running. ~~(reworded)~~.

> Matt: ... So we, when we develop video games for a console, you get a very special version of the console. It may look like a just a tower PC that just happens to have all the components of that console inside of it in some way. It might be look like a retail version of the console with a different color, uh, or, or slightly taller or things like that.

> Matt: And so the Dreamcast was like a mini tower PC and it connected back to the host through Scuzzy. It looked like a scuzzy device as far as the PC was concerned.

As they got closer to shipping the game, the team started burning real discs--GD-ROMs. This let them see how the game would actually run on production hardware. ~~(reworded)~~.

> Matt: So you put it in the machine, you burn the disc, and now you can take that disc and for the first time you can put it into a nearly retail dreamcast. This Dreamcast has had its copy protection taken out, so it will boot anything you put into it. So you put it into the disc drive, you close the lid, uh, you turn it on and it spins up and nothing happens.

> Matt: And you're like, mm. But, but I, I have a ga the game works on the emulator. It works fine, it works perfectly well on the emulator over here where I'm emulating this is, sorry, this is the CD emulator on a real Dreamcast reading this, uh, CD that's actually your, your pc, an ISO image you've built on your pc.

> Matt: Why does it not work on a real Dreamcast? What the heck is going on here? And so how do you debug that? You know, normally you'd bring out your debugger, you put print Fs in or whatever, but it's a retail dreamcast or near enough a retail dreamcast. And you need to know where it crashed. So the solution I came up with was, so there is a single hardware register inside the Dreamcast that you could just poke to at any time.

> Matt: You know, in C star, volatile Charles star blah, or D word star blah equals some number. And that controlled the TV output color when there was no picture. So there is no picture when you haven't configured the screen. There's no picture around the border, the top and the sides of the picture.

> Matt: But if you look at old, uh, video game hardware, you know, the six 40 by four 80 screen was actually sort of in the middle of the CRT screen and the bit around the outside was the border, right? And that was out of spec, really. And it was meant to be black and there was color. There's some signal processing stuff, but you could set the color to be whatever you like there.

> Matt: Taking an aside to this, even the story for the longest time profiling on these machines, right? How do you profile your code? You wanna have a really low overhead. How long did this part of the code take? So we would use that register while we, the game was running, we would say, okay, I'm about to do the, uh, transformation.

> Matt: Then you would do the transformation code and you would set the, the border color to be red. And then you would do the transformation code they say about to the ai, you'd set it to green, you'd do that code. And then because the beam of the CRT is tracing out the whole time and that right into that register takes instantaneous effect, that little border color around the outside, you're using it as a time measurement, right?

> Matt: How many scan lines of a 60 hertz TV screen did it take before the next thing happened? And you know as well that it's very visually representative because as you get closer to the bottom of the screen, you're getting closer to dropping a frame and being slower than a frame rate, a frame refresh, right?

> Matt: So it's a very visceral, visible thing. And so you would talk, any, any uh, developer of like my vintage, you worked in the game industry would refer to things in scan lines. That was your unit of time currency was, oh, I managed to shave a scan line off of that routine or whatever. You know, that was what you would do.

> Adam: It's awesome, 'cause it's, it's so visual, right? Like it really gives you an intuition.

## Scanlines, Profiling, and Visual Debugging (G)

> Matt: It's super low overhead because you're just changing. It's writing a single value somewhere. It's brilliant. Anyway, so we knew that this existed and we'd used it for this purpose, and it was very valuable for that. But that's what we ended up using to debug this issue. So I peppered the code with different colored initialization code with different colors. Then we burnt one of these discs, and now there's a 1x speed, and they're like 850 MB discs because we packed it full to the rafters.

> Matt: So you're sat on tenterhooks waiting for the stupid thing to burn. The technology of the time was incredibly sensitive to movement. So if you banged into it, it would go, "oh fault." The lens would lose track of where it was writing. Admittedly, by this time we were in our nice headquarters in North London. There was an area that we kind of marked out like, "do not walk around here" because the suspended floor is bouncy enough that it will knock the machine around and we may lose a burn.

> Matt: So this was sort of behind my desk, and I was frantically changing the code, building a new image, burning the disc, and putting it in the machine. It's yellow. Okay, now I kind of had a chart. What does yellow mean? Yellow means it got to this line of code but clearly didn't get to the thing that changes it to purple.

> Matt: That's afterwards. Okay, so now we do a new build with the colors reset, and wherever that yellow was, we start with red and move through the spectrum. I was gonna say binary search, but you know, however many distinguishable colors there were. Eventually, we found it, and it was the absolute classic of C programs of the era, although there was a little bit of C++ in there as well.

> Matt: And that is an uninitialized variable. So we had a number in memory that we never assigned a value to. By staggering coincidence, the values that the operating system happened to leave in memory when you went through the developer boot screen were fine. Whatever number was left in memory happened to cause this bit of code to not cause a problem.

> Matt: But from a cold boot, like literally turning the machine off, putting the disc in, and turning it on. Memory is just random numbers, right? You hit this issue, and I don't even remember exactly which line it was. I've even got the source code; we have open-sourced the source code to this, and I can't find where it was for the life of me.

> Matt: But it was a relatively simple single-line change of like, "oh yeah, equals zero" on the end of a line or something like that. And then that fixed everything, and you're like, "crikey," you know?

> Adam: Do you, do you remember what color it was?

> Matt: I don't remember what color it was. No, no. Unfortunately not. No, I, I don't, I don't remember which colors we used or how many I could actually distinguish, you know, uh, unambiguously.

> Matt: But it was definitely one of those, you know, thinking outside the box for debug, you know, this was my print F was just the color I could make the border, uh, during sort of boot up.

## Croc Saturn Bug: Hardware and Cold Boot Issues (H1)

> Matt: So, and the irony was, um, that a very similar bug had happened on the Croc Saturn version that I alluded to before where a hardware register, so this wasn't uninitialized memory in the CPU's like domain. This was one of the many registers that was inside the Jeep. The, the graphics unit was not being set and exactly the same thing.

> Matt: If you booted it through the normal screen, all that a hardware register has been set up. But if you just booted from cold it. It wasn't set correctly. And the, the worry about this or the, the, the, the, the worst part of this is this got to the retail, right? They didn't notice this until they'd already shipped them to stores.

> Matt: And then it was only on cold boots with the ones that had come from the factory that the issue. And it, the thing is almost worse. Again, it's not that it didn't work, it's the fact that actually some of the graphics were inside out. Which if you have a cute crocodile with a, a tongue and a tooth, you know, inside his head the wrong way round, that's kind of disturbing A whole generation of children were, were, were terrified of this sort of garish looking, uh, inside out crocodile head, which, you know, whoops.

> Matt: They, they put it, they actually, for the first set of things, they put it, printed a little slip in saying, you know, Hey, to play crock, turn it on with the lid open first so that it goes into the, Hey, insert a disc thing, which is enough to initialize the registers. Then put the disc in, close the lid.

> Adam: Oh, that's awesome.

> Matt: So the same thing twice.

## Shipping Red Dog: Crunch and Last-Minute Fixes (I)

Back then, making a console game felt like chasing a moving target. PC hardware was evolving at warp speed — new 3D cards, new drivers, new buzzwords every few months. Quake II and Unreal would drop, and overnight, everything else suddenly looked last-gen.

Consoles couldn’t upgrade. You got one shot with the hardware you shipped on. And that gap was starting to show — especially for the Red Dog team.

> Matt: PC games, the edge that they had over some of the more simple console games, like ours was like very dynamic lighting. So they said, look, I don't think this game's up to scratch. This is Sega, who are publishing it for us. We need, we need dynamic lighting. And this was on like a Thursday, uh, or, you know, I think we're gonna have to reconsider whether this is okay to go forward or not.

> Matt: And I didn't get any sleep that weekend, but by Monday morning we had a full lighting system.

> Matt: ... I think we were kind of relenting on it 'cause we're like, well, we don't have the, the time budget to spend doing extra lighting, so we wanna put more explosions and things in rather than than light the, the scene all the time.

> Matt: But, uh, that was a fun Yeah. Time of being under the gun. But yeah, it, it came out, it was, it was reasonably well received. Uh, and you know, it's, there's something nice about going into a store and seeing something that you made, you know, obviously I'd seen Crock Crock had done really, really well. We, that was like the big, one of the things after Star Fox that, that really had helped Argonaut keep afloat was how well Crock had done.

> Matt: But that wasn't my game. It was a game I worked on. Whereas Red Dog, I was there from the beginning. You know, I felt like I was part of the team that came up with the ideas. We argued about what the arc should look like. I designed the engine, I designed all of the, uh, the tooling for it. I wrote the build system.

> Matt: You know, there was a load of stuff around around it that felt like, oh yeah, this is, this is mine. And it worked out. So very fortunate. And again, that was just because one guy, uh, happened to mention it loud enough and I, and I was, I put my hand up and said, I can do that. And he believed me, so I was endlessly thankful to, to him.

> Adam: And you did it too, right? That, like, that's the impressive thing.

> Matt: It worked out.

## Most Proud: SWAT Global Strike Team (J2)

The next project, after red dog, was something fun.

> Matt: We pro prototyped to sort of, um, real time strategy ish, team-based combat game using the Red Dog engine on the Dreamcast, which was wonderful 'cause we could throw away everything and use all the stuff that we'd learned. And I was able to get something running at 60 frames a second at some beautiful thing, rather than the 30 frames that that red dog was.

> Matt: So, it was really sweet and it was lovely and whatever, but you know, the Dreamcast was probably dead on arrival when it, when it even, uh, shipped. You know, it was, it, it was not. Well received commercially overall. So unfortunately it was never to be on the dreamcast. So anyway, we showed the, the company, and I'm forgetting who it was now, um, and they were like, yeah, that looks good, but we've got this SWAT license.

> Matt: Uh, so we were lucky. We got one of the swats, you know, special weapons and tactics US police. Um, we got a license from, uh, to, to make a game for, uh, for, um, I forget who owns the, the, the, the, the DNL.

> Matt: Can we kind of like put them together? And we, we've never done a SWAT game on a console before. So we pitched some ideas, we came and that became swat, global Strike team. And it was originally an Xbox exclusive.

Instead of reusing the Red Dog codebase, the team built a new Xbox engine, with one big focus.

> Matt: We want really beautiful, sharp shadows and we want lights that are very dynamic so you can shoot out any light. 'cause this is a, it's a game, you know, like you want to be going stealthy, so maybe you wanna take out all the lights and then you go in with your night vision goggles and stuff.

Stealth wasn't about textures--it was about lighting. If players could shoot out a bulb and change the whole room, the engine had to treat light as part of the gameplay itself, not just something painted on the floor. ~~(reworded)~~.

> Matt: Well, we learned from our mistakes this time. And so Nick, who, Nick Hemmings, who would ultimately be my business partner years later, and I sat down and we're like, what would our dream engine look like? And we came up with this big laundry list and, uh, of, of things. And one of 'em was like very good shadows, but not the blurry shadows that all the quake games had.

At the time, most engines baked light into low-resolution textures—fast, but blocky. That approach wouldn’t work for a game built around stealth and reactive lighting.

> Matt: So ideas we had for the engine would actually become gameplay elements later on. And so we had this really cool and convoluted system for doing our lighting, which I still think is fab. I dunno that anything else has ever done it, but it was definitely not the way the rest of the industry went. Um, and so what we did is, for every light in the scene, we effectively shot out rays and worked out what it could see, right?

> Matt: What would be the geometry that it could see. And then we stored a separate mesh of the weird spidery mass of where the light would land on all of the surfaces. So instead of storing it as a texture, we stored it as actual geometry. So you would, uh, have this, uh, this area of lighting. Now that was hugely computationally expensive at the time.

> Matt: You're taking scene geometry that's got thousands and thousands of polygons. You're taking every light and you're saying, what, what can, what geometry can this light reach and then cut out the shadows effectively where the light can't be reached? Store that as well. But it meant that we could store each light individually.

Turning light into geometry sounds wild, but it could be done with an understanding of the XBOX hardware and it totally paid off: crisp shadows, shootable bulbs, and scenes that reacted to the player in real time. The line between engine design and game design started to blur.

> Matt: Anyway, this was fab. We were having a whale of a time. We learned so much about how big, big, big c plus plus projects end up looking because we were writing one, but then a spanner came or a wrench, uh, depending on your side of the Atlantic in, in the works and said, well, this Xbox exclusive title, the Xbox, eh, not doing so well.

> Matt: It's looking like a Dreamcast all over again. We should probably also do this for PlayStation two. And that was when the sort of the bottom fell out of our world, because we're like, but all of these tricks that we're doing aren't really PlayStation E like the, the, the, the. All the things that an Xbox can do natively.

The PlayStation 2 was powerful but low-level—developers had to juggle DMA engines and vector units manually, with little support for per-pixel effects. The Xbox GPU could handle all the fancy lighting out of the box; PS2 could push pixels fast but lacked shaders.

> Matt: We were able to come up with a way of remapping the 3D texture into 2D dynamically, uh, so that we could get the same kind of light fall off. And then the blending, oh, so the blending was a real trick. Uh, the, we essentially lie to the hardware and say, Hey, you see this screen over here?

> Matt: You think it's the screen, right? We've just drawn all these lights to it, but actually it's not a 32 bit per pixel screen like you thought it was. We're just gonna tell you that it's an eight bit per pixel, um, alpha image. Right? So you're basically telling it, it's the wrong format now because of some really strange hardware characteristics.

Put simply: they hacked the framebuffer so they could pull out red, green, and blue as separate layers, then rebuilt the lighting step by step. It's a classic move--ignore the usual rules, skip the API, and talk straight to the hardware. ~~(reworded)~~.

> Matt: ...  but like in principle, it was a massive trick and it was one of those like, oh, that's clever.

And that’s why Matt is proud of it: a business constraint forced them beneath the comfort layer. The Dreamcast prototype became a SWAT-licensed project, evolved into a new Xbox engine built around geometry-based lighting, and finally had to be streched to run on the PlayStation 2 through deep, hardware-specific hacks.

The payoff wasn’t just getting the ports working—it was a lesson in how knowing the next layer down gives you options when the rules change.


## Why Chasing Down Problems Matters (AA)

After games, Matt carried that same instinct for pulling back the curtain into a new world: high-speed finance. The problems looked different, but the pattern was the same — when something felt off, he couldn’t stop until he understood the layer beneath. In game engines, that meant poking hardware registers and debugging with colors. In trading systems, it meant chasing invisible timing bugs and asking what the machine was really doing underneath all the abstractions.

Here’s a real example: a weird issue that cropped up at market open. An expensive, high-performing network card kept dropping packets right at market open. It wasn't the most urgent problem, but something about had that same feel as debugging a dreamcast, something about it implied that the operating system abstraction wasnt' working like it should.

It grabbed his attention and he started digging. The first thing he noticed was that the network interface's software needed a huge chunk of memory ready to go. ~~(reworded)~~.

> Matt: And it had a flag that let us, uh, pre-fill in all of the memory that it was gonna use so that it was never, um, gonna be demand page. So normally when you allocate a big slab of memory, uh, in, uh, in Linux, uh, Linux goes yes, and it hands you back an area of memory that has no memory in it. And then as you start reading and writing to it, it actually starts finding the memory and giving it to you.

> Matt: So that means that if when you allocate, you know, 20 gig, it'll go Yep. And it's like, but I haven't got 20 gigs. It's like, yeah, hopefully you won't look at all 20 of those gigabytes, because if you do, we're in trouble. But if you don't, no harm, no foul. Right. You know? Uh, so, but that's really important because that process of faulting in those.

> Matt: Those pages takes time. And it's also magic, invisible time. You know, as far as you are concerned, you just read some bites from the network, but actually, or you wrote some bites in this instance, but actually in this instance that caused the operating system to go, whoops, I lied to you. There's no memory there.

> Matt: I'm gonna come in right now. You know, nobody expects the operating system. It comes in like the Spanish Inquisition and starts like taking up loads of your time. And you're like, I'm in the middle of doing something really time critical and now you are allocating memory for me. This is bonkers.

The vendor saw this problem coming--that's why they added the flag. Their idea was to avoid page faults by reading all the memory up front, basically poking through the virtual memory abstraction to pre-allocate everything. But even with this workaround, things still broke, and in a way that didn't make much sense at first. ~~(reworded)~~.

> Matt: Why the hell, you know, this network thread is the one that's actually having the problem and it should be doing nothing other than looking at these bits of memory. Very long story. But we discovered a tool called system tap, which allows us to like really hook in the lowest level of the operating system and go, why are you doing this?

> Matt: What's going on? And we discovered that the, the, the network process when it was under heavy load was trying to take out a lock and we're like. What are you doing? Network code. You're literally like zero copy network code with zero lock, you know, lock free code and everything. Where the hell is this lock coming from?

Skipping over some steps, here's what Matt found: the flag for preallocating memory tried to trigger page faults by reading a byte from each block in that 20-gig chunk. ~~(reworded)~~.

> Matt: Okay? Seems reasonable. That definitely causes it to become faulted in, except that it had been written in c and when you read from memory, there's no side effect for reading to memory. And so a compiler, an optimizing compiler will go, well, you just read that and did nothing with it. We optimized it away, but it worked for years because it had, you know, compilers had been crap.

> Matt: Um, luckily there was this website that I could use where I could submit a bug report and the patch to say like, Hey, I think, yeah, exactly. I think you'll find that you are, you are not actually faulting in the memory after all, and there's a much better way to do it anyway. But, you know, but we dug and we dug and we dug and we found that issue.

> Matt: And I learnt what system tap was, and that has been a, you know, regular part of my armory for this kind of like tool, um, going forward. And we solved a problem, which was not just in our code, it was in, I mean, we solved our actual business goal, which was like, don't drop packets during the open. And we made the open source software better.

> Matt: So, you know, everyone was a winner in this and it took a long time to get here. ... But you know, there's an XKCD that talks about automating your tools and you know, like if it takes you one minute and it takes you two minutes to build a tool, it's not worth it.

> Matt: And I fundamentally disagree unfortunately, with that particular thing because it does not take into account the lessons you learn along the way. And so while you could sort of say to me, you know, you know, if this, this, this issue wasn't quite as, you know, business limiting as it was, it was actually causing us trouble, but it was just one of those niggling problems.

> Matt: Like, why is that? And I'd left there. Okay. You could have said like, it's equivocal whether it was actually better or not. You sure? But I learnt system tap and I learned how kernel bypass worked and I learned how the, the operating system does this and I learned a compiler thing. You know, all of these things are more important than actually solving the problem.

> Matt: ... the journey is worth it. Even if the, the thing you get to is not, you don't even, maybe you don't even get that, right. It's just you're learning all the way.

## Abstraction Breaking (J3)

> Matt:  So maybe you don't know how the operating system itself exactly works, but know that page tables exist because that may be some reason the why your thing doesn't work.

> Matt: You don't, again, it's gonna be like somewhere in your head, um, that there's a place, there's a starting point for me to look at, to know that these things exist. Not being familiar with it is fine, but just knowing that it's there. And similarly, like if you're up in the web world, like what layers are between the webpage that I'm writing in this format and the actual HTML that goes to a browser, how does a browser actually understand the HTML?

> Matt: Right? There's a lot of subtleties in there. Why does the browser make these stupid decisions sometimes? Well, if you thought about how a browser has to work, well maybe you should think about that. Or, you know, why doesn't my thing work this way? You know, like when I had a friend who'd always say like, oh, this can't be that hard.

> Matt: How hard can this be? And it would be like package management or build system. And then I'd say. Go give it a go. And he comes back and says, it was really, really hard. I'm glad we used something else. I'm like, yes. You know? But those kinds of experiences I think are part of what makes you understand like where the boundaries are.

> Matt: And all you need to do is be able to look, see beyond that boundary, and then be aware of the boundary beyond that.

> Matt: So like, we all work on a convenient level of abstraction, right? The, the, like the, the floor will not fall out underneath me.

> Matt: I don't have to understand exactly why, but I, I take it as red that I'm not gonna fall down, uh, anytime soon. And when you're working in software, it's so convenient to be able to say like, I'm just gonna call this function and it does the thing that it says it's gonna do and nothing more or nothing less.

> Matt: And I don't have to look at it anymore. I don't have to understand any more than like string copy or printf. How does print F work? I've never stopped to think, but it doesn't matter because it works, right? So you live at that abstraction and it gives you so much power because it frees up brain space to do loads of other things that are important.

> Matt: But what I would like to, this is my thesis now, is that like, while it's, you should have a layer of abstraction you are, you are familiar with and you're comfortable with, you should also have a decent understanding of the layer beneath. If you're a C programmer, you should probably understand how the C runtime works to some level.

> Matt: And you should be understand how the operating system interaction works. You don't have to know exactly, but like have some knowledge because one day print F will not work. And then you'll be like, what? And if it's a complete mystery to you, you won't know how to take the first level off and look at it.

> Matt: So I think you should know one level well have a working knowledge of the level beneath you. And then fundamentally, this is like the, probably the, the, the strongest thing is be aware of the shape of the layer beneath that. 

# Outro

That's the show. 

Matt Godbolt's story is a good reminder: real progress happens when you stay curious, dig into tough problems, and aren't afraid to relearn when you get it wrong. If you really understand the layer you work in--and have a sense of what's going on just below--you can turn limits into skills, and your own small wins into tools the whole community can use. 

So lets call this Matt Godbolt's rule: know your layer well, know one layer below it a bit, and know the shape of the layer that is beneath that.

Thank you to Godbolt for sharing the journey. And until next time, thank you so much for listening.