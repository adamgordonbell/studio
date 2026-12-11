<!-- markdownlint-disable -->

# 109 Hateris
## A Introduction and Personal Background

> Adam: You guys both hear me through headphones. Yeah. And, um, I think, you know, the one thing I'm interested in is like this kind of like buddy angle of this story. It's just like, you know, two people, um, solving something together. Um, yeah, but, um, before we start, I usually like to tell people something about myself because it can feel weird to just talk for a long time about yourself.

> Adam: Um, but I've actually had a very, Uh, so I, I work at Pulumi, uh, which is like an infrastructure company. And I started there in October and I find that their culture is strange and I'm struggling, I'm struggling to figure it out. Uh.

> David: What's strange about it?

> Adam: um, Pulumi, I guess the, the founders come originally from, from Microsoft.

> Adam: And I think they found like a real problem with how people handle like cloud infrastructure stuff. Um, so I think the product is very good, but I think that there's, there's like a, um, Um, antagonistic way that people within the company can, can act towards each other, that I find surprising, and like, I, I don't know, I can't, I can't really strongly put my finger on it, but like.

> Felipe: So.

> Adam: mad more than they should, I guess would be a way to describe it.

> Felipe: I, I can comment on this because most of actions, which I worked for at GitHub is a former Microsoft people that got transferred over. And I do think it's a Microsoft culture type thing where there's a bit of an adversarial. Model to it. And I think there's sort of a note of that's the right way to phrase this.

## End

> Felipe: It's not elitism assumed expertise that comes across as hostility when you don't know something or graph something quickly where it's like, you kind of should have known this and it's like, but I don't. And that's not an attitude that is helpful. So yes, I think the thing you're describing is real.

> Adam: yeah, it's, it's weird, yeah, like, I feel like, But then, like, I interviewed somebody before who, um.

> David: Jeffrey Snover?

> Adam: he was talking about Bill Gates and now, like, he was just, like, screaming until, like, spit flew out of his mouth. And I'm like, well, maybe this is, like, Several levels down, but like this is it.

> Adam: Yeah. Anyways, that's my strange day. I don't know. That's not a description of my day That's a description of me over the past couple months trying to figure out like what's what's the deal? Cuz just people yeah, I mean people talk about culture as this thing Um, and I always kind of brush it off, but then you work someplace and they're like, Oh yeah, no, they have a very distinct culture and it's not what I would have expected.

> Adam: I think interesting.

> David: I have, yeah, I have no, I have no trouble believing that. I've gotten incredibly lucky so far with everywhere I've worked that I haven't run into it, but I have heard stories.

## B David's Job Search *

> Adam: Where'd you work, David? Like I missed it.

> David: oh, currently nowhere. I am looking for, I am looking for work. So we will see.

> Adam: nice. I, yeah. I mean, I miss my time off when I was looking for jobs. Like it was stressful at the time, but, uh, but in retrospect.

> David: No, I'm, I'm sure I'll miss, I'm sure I'll miss having free time, but when I'm working, I will not miss spending as much time as I am just putting applications into the void. So I, I'll have a little bit of rose tinted glasses, but I don't think there'll be tinted that rose.

> Adam: yeah, no, it can be. It can be hard on your, like, it can be emotionally hard, especially if you're excited about something and then it doesn't work out and then you're excited and there's like, up and down.

> Felipe: It's the worst feedback loop possible because it's completely random out of your hands.

> Adam: Yeah.

> David: The most recent place I interviewed it with, I had five interviews over the course of two months. And they said, basically, hey, within a week we will get back to you one way or another on the final offer. And that was three weeks ago. I've emailed them back, just never heard anything.

> Adam: Yeah. That's.

> David: sort of thing, if you have five interviews, including one where you get a full site tour and it's a three hour process and everything, You really are getting your hopes up, even though you're telling yourself not to get your hopes up. So that's why we do this sort of thing to distract us. At least that's why I do it. I can't talk for Felipe.

> Adam: That's rough. Uh, yeah. Yeah. Okay. Let's, let's, um, move to a happier topic. Uh, I think.

## B2 ID

> Adam: Um, so why don't you two, just to start each, um, just give me a, you know, state your name and, and, uh, who you are, like a, what's your short introduction.

> Felipe: Yeah. Dave, do you want to go first or do you want me to go?

> David: sure. My name is David Freiberg. I am a material science PhD and I am very very obsessed with a JavaScript game that came out in 2010.

> Felipe: software engineer at HubSpot. I'm not quite as passionate about this problem as Dave, but I've gotten dragged kicking and screaming into it, so I now guess I'm a domain expert on it. And, yeah, that's it. That's me.

## End

> Adam: That's awesome. So, so like going back, you know, the outline you guys sent was amazing. Uh, it had some surprisingly good writing in it for, for an outline actually. But, um, you know, going back before you discovered this game, um, you know, like what's, uh, what's an early project that you guys engaged in that, uh, is of note, what stands out.

## D1 Reddit Project Details *

> David: So, for several years, we had an entire graveyard of ideas that we floated around, didn't quite get to, or we did it, but we didn't publish anything. We played around with GPT 2, back when GPT 2 could still fit on an average laptop. Before that, even, we downloaded, uh, Uh, the entirety of the NIH database of abstracts and use it to make a word vectorization.

> David: We had multiple projects in which we scanned Reddit and attempted to predict Reddit posts. And that was one of the more interesting projects because we both do a fair amount of fiction writing. And at the time on Reddit there was a popular subreddit. Called r slash writing prompts and r slash writing prompts had a number of posts that would get popular per day But it had hundreds of posts per day that didn't and we wanted to know since it takes a couple hours to write one of These stories we wanted to know ahead of time.

> David: Can we predict which story will get popular before? Gets popular before everyone else is competing We want to know can we get our story published and have lots of people read it before there's any competition. The answer is yes You We were able to write a program that predicted roughly 80 percent accuracy within the first 10 minutes of a post being made, whether the post would be popular.

> David: We could even predict before the post was made in some cases because the vagaries of the Reddit algorithm mean that certain times of day are very much better for posting than others. And then.

> Adam: That's.

> David: we found out it didn't matter. Because the kind of posts that get popular are where the entire story is in the title and in the prompt and nobody reads the comments for those.

> David: And it was, it was completely useless in that sense.

## D2 Project Philosophy

> David: I feel like we should have learned something and we just refused to.

> Felipe: Yeah, I think that's the story of all our projects is Invest into something that had winds up having absolutely no practical application, refused to find practical application for the thing we spent all this time on, and there's kind of a delight in that because it means we're not as worried about like, well, how do you monetize the exploitation of the Reddit algorithm?

> Felipe: It's just like, yeah, we figured it out. Okay. Off we go.

## End

> David: Yep.

> Adam: And then like, what would I see if I was back then and tell you guys working on this? Like, let's say like Felipe, I am in your room standing next to you. And it's back then, like, uh, describe the scene. Like, what are you looking at? What do you see? What time of day is it?

> Felipe: What year was this Dave? Do you remember?

> David: this would have been, this would have been 2018.

> Felipe: okay. So 2018.

> David: Factorio, same deal as Factorio probably.

> Felipe: ah, yes. Okay. So at that point I was no longer in Philadelphia. So we were, I was in Boston.

## D3 Coding Together Setting

> Felipe: And so, honestly, it's most, most of this stuff goes as a, as snippets of conversation had over Discord, right? It's like, Dave sends me a message that said something along the lines of like, I just tested the algorithm sorter and I got these results.

> Felipe: And I say something incisive like, Well, those results aren't very meaningful, Dave. What can we actually learn from these? And he's like, Well, let me pull up Mathematica. I'll make a graph. And we, I'd look at the graph and make some more commentary on it. We'd have sort of a discussion about it, right? And the conversation would pick up.

> Felipe: Uh, on and off throughout the day as we're available, so I'll be like, okay, I have to go to make dinner, and I'll go make dinner, I'll come back, and Dave will have posted five more paragraphs in my Discord, and I go read them, and I make a bunch of commentary, and Dave's off swimming because he's, he's done a, he's practicing for an Iron Man.

> Felipe: Were you practicing for an Iron Man at that time? I think you were.

> David: I was just starting to, yeah.

> Felipe: and so he's like, Oh, sorry. I just got back from swimming. I just got back from swimming 8, 000 miles. Let me post some more thoughts. And so like, we we'll go back and forth. It's all.

> David: on. But.

> Felipe: Your magical exercise numbers are meaningless to me.

> Felipe: They're just super human feats of strength as far as I'm concerned. Um, and then from there, right. It'd be like, it would go on to the night and because it's nighttime, we're both available. Maybe we hop on a call and talk about it and screen share, or we hop onto a VS code session and start looking at code and poking at it.

> Felipe: And it just picks up on and off depending on our level of interest. So like, I'll be like, Dave, I have 800 meetings today, so I'm going to be bored. I'm going to be thinking about this. I'll post my thoughts afterwards. Or it'll be like, Dave, I have to work on a big work project. I won't be able to work on this at all.

> Felipe: And Dave will be like, I'm working on my thesis now, so I don't have time to think about this for the next three days. And I was like, okay.

## End

> Adam: awesome, and what does it look like on your end, David? Like, is it the same, or? I don't know, I haven't seen a picture of you, so I imagine you could be in a cave, somewhere, for.

> David: I could be in a cave. I'm not streaming my video because I'm coming to you live from my walk in closet. it's more or less the same for me.

## D4 David

> David: I do a lot of biking and I do a lot of swimming. So a lot of this is, I'll look at a whole bunch of data right before I leave. And then, as I'm biking to the river, or when I'm in the river, I have nothing else to think about or focus on, so I'm just sort of mulling over the data in my head, and when I get back, I, I send Felipe messages in the same way that cannonballs are sent from cannons, sometimes, and so he'll be hit with a barrage of a couple thousand words based on whatever I was mulling over.

> David: I Do a lot of the prototyping. So any reference to mathematic is definitely going to be me. Any reference to practical stuff like VS code is going to be Felipe. I forced me to use things like get and version control and backup copies. Still haven't forgiven him entirely.

> Felipe: I mean, we, we only lost most of a project due to not keeping any backups and not using version control. So, you know, it's not like I, it's not like I've managed to get you there until we did that.

> David: Yeah, this is very true.

> Adam: That's awesome.

> David: it's, it's more or less, it's more or less symmetrical beyond that. Where, if we're working in a call together, it's impossible to really say who's exactly doing what. If we're on a VS Code session together, we're both actively editing the code. If we're on a Google Doc working on a piece of fiction, we're both actively typing and editing.

> David: And How the breakdown goes, it's, it probably looks the same for both of us.

> Adam: You do fiction, too, in the editor, with both, like, two cursors, and a Google Doc, or.

> Felipe: Edited fiction tends to be more Dave will write something and I will do an editing pass and I'll be like, this is good. Dave, you spent way too long explaining your famous theory of language here. I understand that it's interesting to you. It's not interesting to most other readers. And that type of stuff.

> David: we've, we actually have done multiple attempts at collaborative fiction. Felipe is not mentioning it because it didn't get anywhere. And in every case we flamed out after a couple of chapters. But we have done the both editing, both writing and editing on a Google doc at the same time. It's just, we've never published any of it.

> Felipe: With good reason, it's not very good.

## End

> David: Yes, I didn't say otherwise.

> Adam: Yeah, I guess it's not surprising you guys are writers, because you're writing at some point, for sure.

> Adam: Um, so when did, when did Hatris, uh, enter the, the discussion?

## E Hatris and Game Playing

> David: So, this is, this part is actually my fault. Back in 2010, Sam Hughes created Hatress, just published it on his blog as a novelty. Records stood at 30 points from 2010, about a month after the, A game was published, a Japanese, uh, Slashdot commenter named Diyasuke got 30 points. And it stayed there for years and years and years.

> David: 2015, I took a class in general game playing on MIT OpenCourseWare. And this was an interesting class. Instead of writing a program to play chess, or to play checkers, or to play Connect Four, you were writing a program that could play any game given the rules. Instead of just being given a position, you were given a position and also all of the relevant rules that went with it.

> David: And this was obfuscated, so you couldn't just pre program in, Oh, chess always follows this exact format. Let me Call up alpha zero or let me call up stockfish and use it I'm sure people did or could to some extent but by and large you were writing something that could adapt and play Generically, that was the idea and around this time.

> David: I started reading QNTM and I started looking at hatreds And I messaged Felipe a couple of times asking him. Could we apply it to To Hatress, could we apply this game playing? And Felipe quite wisely pointed out that my general purpose game player could barely beat me at Kinect 4. And it couldn't beat me at Checkers.

> David: And Hatress is way, way, way harder than pretty much any human game. And, yeah, Felipe was right about that, so we shelved it. Every.

> Felipe: I will interject that that game playing engine came up every single time we played a game from then forth. So every few months we'd be playing like, I don't know, what would you play on tabletop simulator? Coop. And it would be like, oh yeah, can we make this work for with the general game playing engine?

> Felipe: And so, that conversation happened quite a few times.

## End

> Adam: So is this like, this is the same way DeepMind, like, attacked, like, Atari? Is that, like, the thoughts, or is it related to that? Um.

> David: neural nets at the time. Keep in mind, this is 2015, this is before a lot of the AlphaZero breakthroughs. And so, this was all along the lines, it was Monte Carlo searches, but that was more or less it. Any heuristics you were putting in were manually tuned heuristics. You were trying to find general heuristics that apply broadly, such as, let's say in chess, you play so that you maximize the number of legal moves for you, and minimize the number of legal moves for your opponent. You could transfer that as a heuristic to checkers, and it would work decently well. You could apply it to Connect4, and it would work decently well. You could apply it to Tic Tac Toe, and it would work decently well. Because in all those cases, the end goal is for you to have a legal move, and And for you to reduce the number of legal moves of your opponent to zero. so that's the sort of heuristic that we were working with. Nothing like Atari. You didn't even see a screen of the game. DeepMind's Atari program looks at screenshots and uses a convolutional neural network to parse the image and is looking for image recognition patterns. But this is nowhere near that advanced.

> Adam: yeah, yeah. Well, it makes sense. So what, um, so you dismiss it like this isn't going to happen. So then what, what happens next?

## F1 Computational Challenges **

> David: So what happens next is that in June of 2021 A Japanese computational Tetris expert, and yes, there is such a person named New Jade. Sets a new world record. Now in 2017 the record was raised from 30 to 31. Which is notable because we had actually speculated prior to this true maximum of the whole game was 30.

> David: We thought it might genuinely be impossible to get past 30. guy named Chromie Hex got 31 points. And proved that 30 wasn't the maximum. Maybe you can go further. But at the time we still, we didn't have.

> Adam: it as like manually playing it.

> David: It's hard to say. DSOK in 2010 almost certainly was manually playing it. If you look at the game, it looks like a human strategy just done very well.

> David: Chromie Hexes is more difficult. We've never been able to get in contact with him, so we don't know if he wrote a program or if he did it manually. It looks less human than anything that came before, but it looks more human than anything that came after. So, I'm 50 50.

> Felipe: yeah, I speculated that there might be some, like, mutation algorithm or something that was used based on the initial gameplay, but it's hard to know.

> David: It doesn't feel like a full neural net learning because then he probably would have gotten above 31. Could be something as simple as a brute force.

> Felipe: Yeah, it's definitely based on previously existing strategies, if I remember correctly.

> David: Yes. The first half of the game is actually taken from DSUK's 30 point record.

> Felipe: Yeah.

> David: And then some slight strategy improvements are found. At the time we didn't have the tools to actually approach it in a reasonable way. However, in the intervening time, alpha zero came out. We both got at least somewhat familiar with alpha zero.

> David: And by somewhat familiar, I mean, we knew that it worked and we knew that people had written Python packages that did it. So, when Nutaid came out in 2021 with a record of 32 points, we decided, well, maybe we'll give this another shot. We've had some neural net experience now. Maybe we can write a quick Python script and say import alpha zero.

> David: And adapt it to the movesets of Hatris and get new record. How long could it take? A couple of weeks?

> Felipe: Very rudely, it turns out there was no Python library called AlphaZero, and there was no Python library called ImportHatris with all rules. So, it took a little bit more than that.

## End

> Adam: So what's your version of this, Felipe? Like, so there's a lot of we used here, but was it more David, uh, sending you these cannonballs about hatreds or what's the.

## F2 Project Dynamics and Discussions *

> Felipe: the conversations with Dave usually go like this, um, Dave will send me some idea like, I've been thinking about how we can use, uh, I was thinking about how we can use machine learning algorithms to solve a game. And I will say, Dave, that is wildly impractical. How do we make your idea practical?

> Felipe: Because I like the core of it, right? I really want to like, maybe we can't solve every game, maybe we can focus on one game. And we'll narrow the idea, we'll refine it, we'll talk about it, and we'll come up with sort of a practical approach. And that's usually where the conversation will end, right? I'll be like, yes, we can't predict all stock markets forever, but you know, you could maybe focus on predicting one stock and you could use all these other variance factors to figure it out.

> Felipe: And I read this good paper. Maybe you go look at that. And then, if Dave actually likes the idea, and I know if he does or not, two days later to a week later, he will show up and say, I wrote a Mathematica script for this, here is the data that I got from it, here's the parts that don't work, I didn't use a database because I don't believe in those, and all the data is sitting in text files in my hard drive right now, and it's full of these, and I'll be like, Dave, I gave you like four practical ideas here, why did you do it this way?

## End

> Felipe: And so, and so on and so forth. Right. And so with hatreds, the approach was generally, I think you actually attempted to use the generalized engine on it for a little bit. Um, and obviously that didn't work very well. And then we rediscussed it every once in a while. And it always, it was always the limitation of like, well, I don't think we have a practical approach to this.

## F4 Hateris start

> Felipe: At the time when he brought up, um, alpha zero, I was playing a lot of go and I had seen what alpha go could do. And so I was like, Oh, actually, I do think this has a lot of potential. Let's talk through the actual practical implications of doing this. And at that point is when I knew this was the idea we're going to do, right?

> Felipe: Because that's usually the point where we reached the, here's a practical implementation and we start writing code is when the project is happening. And so I was like, here's what I think we need to do. And then Dave started working on an emulator and I was like, okay, we're doing this, I guess, because Dave has started working on an emulator and I'm not going to be able to gently guide him away from the idea of doing this.

> Felipe: And so that's what kicked off the project in my brain. That's where it went from impractical idea we're discussing, which is 90 percent of our conversations, 80 percent of our conversations to idea we are doing.

## End

> Adam: how do you, Um, how'd you build an emulator.

> Felipe: you should talk about this since you're the one who started building the hatred simulator.

> David: That's fair.

## I1 Technical Challenges in Building the Emulator

> David: So we built not one emulator. We built six total. started in Mathematica just to get something that worked and to get an idea of how slow things were. In Mathematica, a single move took about a tenth of a second to calculate. And there's a fair amount of computation that goes into Hatris.

> David: Because the hatreds algorithm doesn't give you a piece at random. It looks at the well and it calculates which piece is going to be worst according to a minimax algorithm. It makes sense that it would take a little bit. Our current one runs approximately 200, 000 times faster. So currently we run about 5 microseconds per move per core. So even if, even on a single thread, that's still tens of thousands of times improvement. The very basic emulator consists of just trying every possible spot that a piece could go, and, and doing the minimax algorithm from there. It was not very fast in Mathematica. Among other things, we used arbitrary length integers to store a 1 or a 0 for the grid of squares.

> David: This is not an efficient way of storing a grid of squares. This is really, really bad, in fact. So, what Felipe eventually convinced me to do was rewrite it from Mathematica to Python, which was barely any faster because Python also has arbitrary precision arithmetic, and then from Python to Rust. And this, I will blame.

> Felipe: we would have just written it in Rust.

> David: yes.

> David: I will blame this on you because I don't think I would have gotten into Rust if you hadn't dragged me into it.

> Felipe: And that's also why we did all the multithreading, is because I was like, we can use multithreading in Rust and make this problem easier. And multithreading is great, except it just adds more problems to your already long list of problems. But yes, I do take the blame for that particular approach.

> Adam: and.

> David: as background, the sum total of both of our experience in Rust up to this point was six blog posts we wrote going through introductory Advent of Code problems. We had no other experience with the language. We did six AOC problems, and our seventh thing was re implementing Google's AlphaZero algorithm, complete with GPU neural nets, from scratch.

> Adam: oh, wow.

> David: It was a bit of a leap.

> Adam: Wow.

> Felipe: clear, we did not succeed.

> David: No. No. So, over the course of about two months, we worked on the AlphaZero approach. We did implement the algorithm. Our best ever score was 22. And further training was actually making that score worse. By this point, the record has jumped from 32 to 34, 38, 41, 45, and then 66. So we are a third of the record.

> David: We are further away than when we started. Literally. And we don't see any sign of AlphaZero ever getting better. And we start reading the paper more closely and we see the paper is Full of things like training for 500, 000 games per generation. And we look at our speed and we, we cannot do that. If we're going to get anything, we've got to get a little bit more efficient.

> David: Yes.

> Felipe: doing like 10, 000 games in a day tops for a generation. I think we were not, the numbers were not good. We were not producing the type of, um, the type of games that we needed in order to train the dataset. I think we did some math and we're like, if the games get any better, this will actually be even worse because the longer games will take even longer to process.

> Adam: oh, so this is the, like the alpha zero paper? Like, or what? Yeah.

> Felipe: we read the AlphaZero paper and the AlphaGo paper. And we took the parts that we understood and implemented them and the key element being the parts that we understood because at some point I remember we were talking about this and then the topic of Dricholet noise came up and I'm like, I don't know what that is, Dave.

> Felipe: And Dave looks at me and says, I also don't know why that is. And I'm like, so are we using it? And I'm like, I don't think we actually implemented that anywhere. Does it matter? And then we look and we're like, it looks like it could be important.

> David: but the problem is that when we actually implemented it, our results got worse because they were trained without the Dirichlet noise.

> Felipe: Yes, because we didn't understand what we're doing, Dave, because we didn't understand the paper. I would say three things. Um, scale is definitely one.

> David: this is something that's going to come up a lot in the course of this interview, by the way.

> Adam: so basically the, the, was it that your code was slower? Just this needs to run on a scale that was inconceivable for, for this challenge or like what, what I'm missing? Like what's the reasoning that it, uh, was not a success?

> Felipe: the big ones in our blog post talks about that a little bit, which is like, what we needed was a data center's worth of, uh, TPUs hooked up to a bunch of hard drives and. Computers running all day so that we can change meta parameters and test things. Um, so that was a big factor to was our implementation was the implementation of two people who read and half understood a paper and then skipped over some fuzzy details that clearly didn't matter that, um, turns out probably kind of mattered, they were probably important and like three, I think we just fully didn't grasp the scope of what needed to happen in order to make this an effective solution.

> Felipe: So we were kind of like. Stuck in that circle of tweak a thing, it gets worse, but did it get worse because we tweaked the thing or did it get worse because we're in a local minima and don't know how to fix it. And then we don't can't iterate on that because we don't have the hardware in order to iterate on it properly.

> Felipe: So it was just a thing where it was like, we're going that feeling you get when you know, you're approaching a problem in the incorrect direction and that yes, you can keep tweaking things, but nothing is going to get you out of this hole is I think the sentiment.

## End

> Adam: Was there like. In this time, mainly just with coming up to speed with Rust or something, like, was there moments of, Oh, this is working? Like, I've been pulling my hair out, and now it looks like we're making forward progress? Anything come to mind?

> Felipe: Was this the project where we had to, um, reinstall the Linux kernel or was that the GPU, the TPT one?

> David: that was the GPT 2 project. And that was the NVIDIA kernel, not the Linux kernel. I.

> Felipe: okay. I remember there was a, I had to reinstall all the, I had to reinstall the kernel to make things work, but, but that wasn't this project.

## H1 Progress and Frustration *

> Felipe: There were a lot of things where it was just like, you get some obscure error.

> Felipe: That is like some rust backtrace error. That is a, that is a segment overflow somewhere. You're like, what does this even mean? Why is this segfaulting? And we just look at it and either fix it or say, actually, we won't use this library anymore. It's fine. We don't need to use sparse matrices. That won't help anyway.

> Adam: And, uh, wait, so that's, that's more of a moment of frustration, was, But, I mean, moments of frustration, they're interesting too, But was there moments where it seemed like you were making forward progress, or was this whole, uh.

> David: mean, there, there were. My personal record for playing Hatreds myself is 10 points. So the moment when it first beat me, that was exciting. And there was a couple weeks period where it slowly rose from Single digit points to 22 points and that did feel like it was getting better and then it just it just stalled and No matter what we do we couldn't improve it But there were moments in there where we were really happy.

> David: There were moments in there where we found ways of speeding up our, our emulator and getting more games per second. I'm not saying it was all bad. It's just the bad is the part we remember because the bad, chronologically speaking, was the majority of that time.

> Felipe: I have a very fond memory of sitting with Dave on a voice call, actually, and, um, just looking at games that, that had been played through and like trying to figure out if there were commonalities or traits and what the network was trying to think of as we went through these things. And if I remember correctly, you made a little emulator that let us look at the games in Mathematica and it was like clicking through and seeing, okay, what happened here?

> Felipe: Why did it do this? And then looking at a movement being like, that move is terrible. Why would it do that? Why can't the network figure out that it shouldn't be doing this? It was probably like one in the morning or something as we're doing this.

> David: Yep.

> Felipe: It was.

> Adam: That's awesome. Um, how long did the, like, how long is things running for? Like, I'm trying, like, so you have your program and it's performing some type of search, I guess, but like, I don't know, what am I seeing? Like, is it running for days and it occasionally emits, like, a game and you, then you plug it in and play it or like, what would I see during this time?

> David: So you would see a text file. And it was a text file because Felipe never felt like writing a proper log, and so I did it. And what you see there is. When we're in the AlphaZero phase, you would see a printout of a game. And every new game that was played, you would get a list of lists of numbers, where each list of numbers represents well written as binary.

> David: So if you had 0, 1, 1, 1, 1, 1, 1, 1, 1, 0, that would be written as 5, 10, for instance. And, uh, You would get logs of these and each well would come with a score if it had gotten any lines. It would come with the network's heuristic estimation. It would come with a couple other bits of metadata like how many children it had and so forth.

> David: And you would see tens of thousands of these. We would get one every few seconds, one game every few seconds. And we would control F through to manually look for the high scoring ones. Or we would throw it in a quick Mathematica parser, and that would look through for the high scoring ones. Most of them were not terribly high scoring, of course.

## End

> Adam: And is this where you, I mean, you talked about in the outline about, Developing relationships with numbers and seeing the matrix.

> Felipe: I don't think that was quite yet. I think that's after you'd implemented the gosh, after we'd done some of the matrix math stuff, the.

> Adam: Well.

## H4 Magic Number

> David: so this, there is a number 0. 0946044921785. Feel free to cut that out of the podcast. I understand that's not terribly riveting for listeners. That number Was a number that showed up in our log files when we were developing our neural network for the first time. This is before even we get to the proper alpha zero search.

> David: Before we get there, we have to have a neural network that trains on anything at all. And so at the time we had some bugs in our neural network implementation and one of the bugs we had. Was that occasionally the neural network would get stuck and it would only emit zero for its score prediction. I saw that number and I sent a message to Felipe and said, we have the bug again. Because immediately looking at that number, the only way it could possibly happen given how we calculated loss, was if every single, uh, if every single prediction the the neural network made was an integer prediction. And the only way that can happen with floating points is if they're all zero. But it occurred to us after the fact how absurd it is to look at a number like that and in five seconds make that realization.

> David: And the only reason that's possible is we spent so much time looking at these numbers. The patterns just become visible.

> Adam: that's.

> Felipe: really annoying thing is I made fun of Dave for it, and then two days later, I was looking at the logs and I saw the same number and I said, darn it. Okay, fine.

## End

> Adam: That's awesome.

> David: Yes, I use we here correctly for once.

> Adam: Wow. That's impressive. Okay. So tell me. What happens so you become disillusioned? What, what happens next? Alpha zero? Goodbye?

## H2 Project Redirection and TPU Grant **

> Felipe: This is kind of one of the moments that happens in any given redirection point, right? Where you're like, I'm still interested in the core idea behind this. I still want to solve this problem. But whatever it is I'm doing isn't working for whatever reason, and honestly I can pretend that this is a measured decision where you sit down and you make a list of pros and cons, but really it's how annoyed am I at this and do I still want to keep fighting with this specific set of problems, right?

> Felipe: And so you can tell when you've reached that point with us, because what happens is we work on literally anything else in that project space in order to avoid continuing to work on this. And so when Dave showed up with, I think, another prototype, I was like, Oh, we must be frustrated at doing the, um, I continue to train this neural network.

> Felipe: Let's, let's, let's explore that approach for a little while. And then maybe get back on the neural network if we need to. I think we had a conversation where I basically said, I don't think at the scale we have, unless we're going to shell out a ton of money to Google, we can do this. Is that when we applied for the TPU grant?

> Felipe: Because we looked at this, we looked at like, what would it cost us cloud wise if we wanted to do this properly? And the answer is it, sorry, go on, no.

> David: Oh, go for it.

> Felipe: no, go.

> David: It, the answer was it would take about a month's worth of a thousand TPUs running full time. So we applied for a grant to get a month's worth of a thousand TPUs running full time, and we got the grant.

> Adam: Oh wow.

> David: we never used it because it was much, think about Merchant of Venice, the pound of flesh not including any blood.

> David: That's more or less the scenario we encountered here, where we had the ability to use for free thousands of TPUs for about a month. We did not have the ability to use for free any of the CPUs that we would need to coordinate those TPUs.

> Felipe: For the hard drives.

> David: were still doing the majority of the calculation, vast majority, but the cost, even of that, of the ancillary controls and logging and so on and so forth, would have been well over our budget. > Felipe: our budget of 0 in a shoestring, to be clear.

## End

> Adam: I love the Merchant of Venice reference because, uh, like I read it in school and I remember really liking it and nobody has read it because it's quite anti semitic and has been dropped from all, uh, curriculum. So I think.

> David: It's not even that anti Semitic.

> Adam: well, it's, it's enough.

> David: has the whole, Uh, Am I not human speech?

## N2 Blog Writing and Distractions

> Adam: No, he's quite, uh, an endearing character in a way, right?

> Adam: Uh.

> David: it, I don't know, I, I, I quite like that particular story, and it's frustrating that portraying any kind of negative sentiment is seen that way, even when the negative sentiment is, in a lot of ways, rejected by the characters, or at least some of the characters.

> David: Shakespeare generally makes it clear who you're cheering for when you're, when he's writing these. Although.

## End

> Adam: he can make that big speech, right? And it's quite, yeah. Okay, sorry, I got us up top.

> David: No.

> Adam: to the end. I'll use it as an example sometimes and people will be like, I have no idea what you're talking about. Um.

> Felipe: you work with Dave long enough, you get a lot of literary examples.

> David: So, uh, before we wrote our big blog post, uh, while Felipe was doing some actual editing and making the data we had understandable, I got really distracted and I was rereading Goethe's Faust. And I wrote a 3, 000 word rhymed stage play poem about hatreds. In which, instead of Mephistopheles, we are tempted by Alphistopheles.

> David: And it's, uh, as far as I can tell, not a single person has made it all the way through. Which is kind of funny. Aside from, I don't, I don't count you. Uh, one person on Twitter attempted to and swooned, to use his words, swooned halfway through. Which felt, felt fitting. Uh, so, this.

> Adam: I did start to read it. I'll tell you.

> David: I, I do not blame you at all, trust me.

> David: It's. The, the sum total of the global audience for that poem is roughly two people. It's, it's fine.

> Adam: so.

> David: But we do, we do talk about, we do talk about literary illusions quite frequently. The, the phrase Odysseus tied to the mast comes up a lot. Whenever we're looking at things that are really, really tempting, but that we absolutely cannot afford.

> David: And so we get to just indulge fantasies of shelling out tens of thousands of dollars for TPUs without actually risking spending tens of thousands of dollars on TPUs because we don't have that money.

> Adam: That's awesome. So, yeah, what happens next? So we're, we've, so you guys just don't want to work on it. You get distracted. You try to do other things. And then what's next?

> Felipe: We try to do other things, but we're still obsessed with the problem and the problem, right? So like, we're still looking at log files. We're still looking at htrs. We're still having conversations that basically go along the lines of like, Well, this approach isn't working. Can we like, I don't know, kick the network in some way?

> Felipe: Is there like a magical trick we can do to make this better? And is this around the time that the new record gets posted? No, that's the, that's this around time New Jade explains his approach.

> David: Yes.

> Felipe: And then we read about New Jade's approach, which is a heuristic based approach, and we're like, none of this is that hard compared to what we're trying to do.

## P Nujade's Approach and Translation *

> Felipe: I bet we could come up with a better heuristic. We're good at looking at problems. And I think that idea sort of overtakes everything else. And we're like, okay, what does a heuristic look like if we're starting to think about this problem? What are the things? We should consider that new Jade hasn't thought about looking at this problem because sure he's a computational Tetris expert That's been studying this problem longer than we have and come up with a better solution But obviously we can do that.

> Felipe: We can do better than that. We can come up with a better idea Um, and I think that's what starts things. Is that right Dave?

> David: Yep. We decided that good artists borrow and great artists steal. And that is precisely what we did.

## End

> Adam: So Nujade, I mean, Nujade is, Japanese like so what happens? I mean, how do you guys decipher this? Like are you are you guys will translate sending each other things or.

## P2 Nujade's Approach and Translation *

> Felipe: he posted a gist that included his entire approach in Japanese and Google Translate was sufficient with pictures to figure out What was going on? We've been looking at Hatreds for quite a while at this point, so we, like, there was nothing in the explanation that we needed to have explained to us as far as, like, how does the game work?

> Felipe: What mechanism am I using? We were mostly interested in the broad strokes, like, What are you looking at? And he made some really good graphics actually that really like captured the idea of the shapes of things that he was looking at and that was very helpful and it was a pretty succinct explanation.

> Felipe: It didn't get into a lot of like the technical implementation details which was exactly what we needed so it was just a really good bright up job on his part even in Japanese because which we don't understand. So.

> David: And then.

## End

> Adam: this bring the excitement back? Like what happens to you to? I don't know. Is there a lot more discord to talk once this happens or I don't know.

## R2 Recreating the Heuristic

> Felipe: I think Dave sent me a message that said something like the new record is what 61 points and I was like that come on you hit 66 points I'm like that can't be right Dave. The last record was 45 points and we've speculated that the roof is at like 50 maybe 60 because of course every time there's a new record right we raise the roof by like 10 points like there's no way it's humanly possible and at this point I say something along the lines of famous last words oh the maximum score is probably around 100 then I think that makes sense.

## End

> Felipe: We are also doing some other data research.

> Felipe: I think this is around the time Davey started doing like parametric analysis of other well sizes. So that we're looking at like, if it's a lower well, what is the maximum possible score? Because the tree is small enough, you can fully explore the well and you can say, Okay, this is legitimately the maximum possible score you can achieve.

> Felipe: And so we're looking at that, right? And we make a little graph. And if you connect the dots on the graph, it goes like, I forgot the exact point values, right, but let's say 8, 12, 20, question mark, oh, okay, so at our well size, it'll be 100, and we're like, yeah, 100, 120, that feels like a reasonable maximum size.

> Felipe: Okay. So DJ got 66, and we're like, okay, how did he do this? And we find the, he posts the gist, we look at it, and a lot of our conversation before we see that gist is like, did he use, is he using alpha zero? Is that the technique he's using? What other techniques could he possibly be doing? Can we message him and find out?

> Felipe: Um, I don't think we messaged him yet, but we definitely started looking at, like, what could he be doing. And so we read the gist and we're like, okay, none of this is that, like, revolutionary in terms of, like, there's no giant conceptual leaps that we need to make to understand this. We don't need to implement some crazy low level neural network or anything like that.

## R2 Improving the Heuristic *

> Felipe: And so we say, okay, let's just start by recreating the work. See if we can get something similar. And then we can start tweaking the heuristic to make it more suitable with our understand. And what we'll bring to the table is we'll do a lot more data analysis and we'll have a better idea of a heuristic or things we can add to it.

> David: from there, it took us about five months because we made two crucial mistakes in our re implementation. And each mistake cost us literally months of runtime.

## End

> Adam: Oh, wow.

## S Challenges in Reverse Engineering

> David: Uh, we did not completely reverse engineer what he did on the first try. And so instead, when we eventually fixed these, We really didn't want to wait another month to find out whether for.

> Felipe: one takes about a month because it goes through the.

> Adam: Oh, wow.

## T Beam Search and AWS Implementation *

> Felipe: it has to, so the core idea is it's a beam search. So it plays a very large number of games and picks out the best ones to build the game tree forward, essentially. Each run took a very long time because we're running it on a computer.

> Felipe: We're running it on, what was it? Eight cores with some limited about four cores with some very limited amount of Ram. And so like each run takes a month and it's a month of looking at the logs, go see them, seeing the score slightly increase in me, like, Oh God, I hope we didn't have a bug in this portion of the code, because if we did, we're gonna get two weeks in and have to start over and there was a lot of.

> Adam: you write the first version of the program and then you start it and you're like, this is going to run for a month and then what, what, I mean, what happens?

> Felipe: very hopeful was going to run for less than a month and then it was just much slower than we had expected. I think. The conversations with these things always go like this. How long could this take? I don't know, a day? Sure, a day seems reasonable. And then it's a day later, and I'm like, how far has it gotten?

> Felipe: Well, it finished the first beam. Okay. So, two weeks? And we're looking at log files, and we're discussing what's going on, and obviously it's a lot of just refreshing log files and talking back and forth and being like, Well, the newest highest score is this. Um, I remember I would sign off for a cop on discord.

> Felipe: I'd see a message from Dave. That would be like, the current score is 30. And then a message an hour later, the current score is 32. And we'd hop off a working session. Right. And I'd hop back onto the console connect to look at the logs and I'd send a echo message to echo to anyone else on the server being like, Dave, are you still online looking at the logs?

> Felipe: I'd get a message back being like, yep. Like, yeah, okay.

> Adam: And so you did climb to 32. Well, the record was what at that point?

> David: the record at this point was 66 And we eventually got our way up to 53 over the best one of these searches, which was this still very good It was second best of the world. It was better than anybody else except new Jade, but it was not white good enough And so that's when Felipe got the idea To instead of using the single desktop computer that was at this point already five or six years old Instead let's actually purchase some computer time and just get this over with in a day.

## End

> Adam: Yeah, yeah.

> Felipe: The big gimmick is we'd added a.

> Adam: before we jump into I assume that was AWS, or where did you do.

## U AWS Execution and Budget Overruns *

> Felipe: Yeah. So I've done a bunch of DevOps stuff, but AWS is my most familiar cloud providers. I was like, AWS seems like a reasonable choice for this. And so I went out and I priced it and I looked at various solutions. I said, okay. What we're looking for is a large number of threads. I forgot the instance type.

> Felipe: This one has a lot of threads and it's like 10 bucks an hour. If we're going to run this for 10 hours, it was less than that. It was like 5 bucks an hour. If we're going to run this for 24 hours, this feels like a reasonable price to pay to get this project done. And at this point, we have a shiny brand new heuristic.

> Felipe: We've added our own new magical fields to it that will totally make everything better. We've gotten 53 points, so we know that it can be done. And so I think the math we did was like four cores takes a month, divide the num divide the month in, and we need this amount of cores. And it was like, I forget how many it was a few hundred.

> Felipe: Do you remember Dave? I think it was like 72 or.

> David: 72 Yes.

> Felipe: 72 cores, a lot more Ram, we can make this run quickly. And we did some back of the napkin math and came up with a budget. And then I said, this is how much it's going to cost Dave. And Dave was like, okay, we can go have these on it.

> Felipe: That feels reasonable. Um, never trust my budgeting decisions ever. I have always every single time wildly underestimated the cost of doing the thing. Um, so we get it set up. I set up the AWS account. None of this is like very challenging because it's all just set up to be click and go set up the instance, the SSH into the instance, copy your code over because now we're using version control so we can just get clone the stuff over.

> Felipe: You're welcome. Dave, um.

> Adam: Ha ha.

> Felipe: install the dependencies, get everything going and kick it off. Right. And honestly, it's blazingly fast. But you're like, wow, this is going very quickly. Exactly as we predicted. Do you want to continue, Dave? Because what happens next is more from your point of view. Mind.

## V2 Record Verification Process

> David: so then problems start to come up. We actually shoot past 66 points And then we start to realize, well wait a minute, if the game lasts longer than we predicted, we're going to have to pay more than we predicted. Which is one thing, except this was already at the 48 hour mark, we were already at more than twice our allotted time.

> David: Because we forgot, multithreading only works for the actual beam. When you're saving everything, when you're saving the progress from one time step to another, the file read and write, that's single threaded. That's not sped up at all. That was a negligible amount of time when we only have four cores, but when we have 70, that's now the majority of the time.

> David: And so, our cloud computing budget sort of retroactively increased from A hundred, 250 to 200 until finally the, well, the game finished just before midnight and we got 86 points, 20 point improvement on the record. Huge, huge, huge milestone.

> Felipe: you, this is a Friday night, right? My wife is like, are we going to do anything? I'm like, I have to stare at this screen and see if we're getting a record. She's like, okay, we have plans tomorrow. You remember? I'm like, yeah, this is fine. Dave and I will be done by this, by like, two in the morning at the latest, right?

> Felipe: And so now it's midnight. We have a world record. We can see the world record, right? And we're like very confident there are no bugs.

> David: And.

> Adam: what do you do with the world record by the way like how do you register this or I mean? Maybe you'll explain.

> Felipe: we'll get to that. There is a process for doing this. It's a, it's a very formalized, very serious thing. Um.

> David: yes, so the issue is at the end of the game, we now have. A position, and that position is the final position of the winning game. That's not an entire game. We need every position that every piece has gone in for the entire history of the game. To do that, we then reference all those save timesteps we made earlier, which is also a single threaded process, which is also something we didn't anticipate.

> David: This is even slower than going forward. We thought it was going to take at most an hour, and an hour later it was barely started. We did some back of the envelope calculations and we predicted that it would finish by the time we woke up in the morning. It did not. The, by the time we woke up in the morning, it turns out our back of the envelope calculations was based on the smaller time steps at the end, because the beam is running out of options, the number of wells stored at each time step is smaller. When we woke up, it was going to take us another 12 hours to finish, and.

> Felipe: might do, we're looking at our budget, like. I guess we can't stop it at this point, right? M.

> Adam: cuz it's all gone right if like you have no way of putting it together if you stop.

> David: correct. If we stop at any point before the f it finishes, then there was no point to the entire run. We need every ti we need every position of every well or else we just can't get there. Finally.

> Felipe: m mind you, this is peak software design, right? You should always design your processes so that if stopping them at any point destroys all your work, that is how you are supposed to design software.

> Adam: you have to redo it every time from scratch, with no splints. It's.

> David: No excuses. No backups. It, it keeps you, keeps you on your toes, I think. But. Finally, we had the record. It was 86 points. We immediately downloaded it. We got the files transferred off AWS. We stopped the money spigot going into AWS. then it only took us another hour or so to enter the game. And so to answer your question from earlier, how do you actually enter the game?

> David: The answer is, we took our list of numbers, had a Mathematica script that turns it into a list of pictures. And each picture represents where the piece is going to go. And then we sit there on a screen share for an hour, manually hitting arrow keys to move the piece into the appropriate position, and. We, uh, we vowed to automate it before the next record, and then we didn't, and the next record took even longer.

## W Post-Record Reflections and Community *

> David: And after that, we finally did automate the thing, because by then, it would take multiple hours to actually input all those arrow keys correctly.

> Adam: your hand playing, basically.

> David: has an undo button, so it was possible to fix mistakes. It also has a replay code button where you can enter the replay code of a game.

> David: And that's how very much preferable to doing it by hand. But.

> Felipe: Because there's a deterministic replay code so you can generate it by just knowing what the moves are. We just never wrote the script for it, so we were like, how long could this take?

> David: though, we had it. And by this point we had found NewJade. We found him, uh, hanging out on a computational Tetris Discord server. And we were able to get in touch with him that way. He sent us his congratulations. He mentioned offhand that he had his eyes set on a new approach, but that, uh, that approach was going to take a backseat for now.

## End

> David: And we figure, we figure it's over. Aside from the three months we then took to write the blog post about it.

> Felipe: But we did write the blog post, though. I was 90 percent convinced we were going to write 70 percent of the blog post and then say, eh, who even cares about this game and move on with our lives?

> Adam: And, but, like, there's a high scoreboard, right? How does it get on there?

> Felipe: So, th Go on, Dave.

> David: it, it gets on there. There is actually a funny story about this too. The official scoreboard is just the comments thread where, on the blog post page where Hatress was originally posted. However, in recent years, everybody was posting it on.

> Adam: With. Illuminating.

> David: QNTM designed his own, uh, data representation scheme so that you could fit more binary data in fewer characters to get around Twitter's character limit, which was 140, later raised to 280.

> David: And the, is very proud of the fact that you could use this to post hatreds high scores on Twitter. And so, we posted a video on Twitter, we tagged him, And he very reasonably responded, Well, this is a very nice video, but can you send me the replay so I can verify it? Because otherwise we could have, we could have just modified the game to make it easier, and then posted a video of that.

> David: And Felipe sent back, he sent the replay code, and said, sorry, it couldn't fit in a single Twitter post. just to sort of rub salt in the wound, I felt, I thought it was, I thought it was appropriate anyway.

> Adam: And did he react to that? Or.

## X Blog Post and Scoreboard *

> David: Yeah, he, he congratulated, he confirmed that the record was legitimate. He was extremely impressed at the level of effort we'd apparently gone through. Because we mentioned at the time that it had taken us 11 months to get this. And, yeah, from there, we write up a blog post. We throw out the previous 10, 000 word blog post we were going to write, because that was all technical details on single player AlphaZero implementation.

> David: Which wasn't actually how we got the record, so it was kind of.

> Felipe: it was also like, not any, it was also like, bad in the sense that it was like, technically correct in the worst ways. It was missed details, there was stuff in there, it was just, what we tried. No one wants to read.

## X3 Personal Impact *

> Adam: So did your wife, uh, forgive you or understand that last weekend? Or what happened there?

> Felipe: Oh, she was, she und, she indulges my um, I am doing a project with Dave, because she doesn't want to hear anymore about Hatred at the Dinner Table, so it tends to be a lot of, are you doing stuff with Dave? Yes, okay, I will leave you to it.

> Adam: Hey, yeah, I don't need the details. I've heard them before. That's awesome. Uh, what is, what's on your side, Dave? Is there, uh, I don't know what your situation's like. Is there any relationship strife ever caused by these projects?

## End

> David: No, I can't, I can't say that there is. Uh, I, I, I expect it could happen at some point because I can't see giving up doing these projects at 3 in the morning anytime soon. Uh, but, I'll cross that bridge when I come to it.

> Felipe: I, I think a lot of the Strife and Dave stuff is. Dave, I want to work on this thing. Oh, sorry. Dave has to go bike a million miles or is rebuilding a shed for someone or has promised to haul scrap iron around.

> Adam: Classic.

> David: of these have happened. When you have a, when you have a pickup truck, everybody wants to be your friend on moving day. It's great. Ha, ha.

> Adam: Mmm. Yeah, I can see that. That's why I don't have one. I mean, that's It's actually not among the top reasons why I don't have one, but it is a something to know. What um, I lost the thread. Where are we at in.

> David: So, right now, we have finally gotten our world record. We are the record holders. Everybody's congratulated us. We've published the blog post, and it's, as far as we're concerned, it's over.

## Y1 Rust DC Talk *

> Felipe: And what reasonable human beings would do at this point is stop thinking about this problem you have already solved and gotten the world record for.

## End

> David: Except there is a, uh, there is someone interested in hearing us. Namely, a group of people called Rust DC. They're a group of Rust developers based in Washington DC, as the name would suggest, who want to hear a presentation about how it was like, what it was like on the Rust side. Because when you're an experienced Rust developer, when you've been doing this for years, it's hard to put yourself in the mindset of a beginner. If you're a beginner, it's hard to explain stuff at a high level to a high level audience. If you don't know what a for loop is, your thoughts about how Rust syntax work might not be terribly useful. So, we were sort of best of both worlds in, uh, for them. They wanted to hear our perspective on what it was like Doing a non trivial, complex project involving multi threading and GPU integration and all that. Doing it as beginners to the language and having to learn the language from scratch. What did we like? What did we not like? All the.

> Felipe: How many times did we yell at the borrow checker? A lot.

> David: Yes. How many times did the bar checker yell at us? Even more. Uh, how many error messages did we collect?

> Adam: there's this term I love which is like the intermediate plateau. It's like, like when things are hard, there's like a spot that people die, you know? It's like past, it's past going through all the beginner tutorials. It's like in that I'm not yet an expert, but there's like a lot to learn, but there's no specific tutorials or like guidance on what to do past this point.

> Adam: It sounds like you guys were like, Hey, we got through the intermediate plateau. Like, let me tell our tales type thing. Is that.

> Felipe: I think that's fair. I think that's a fair assessment, right? I wouldn't call myself a Rust expert, but I think that there could be arguments made that we have Rust expertise, and we definitely reached the point where we could understand what a lifetime was, and not be like, I don't know what it wants for me to do here, and not be afraid of cloning things, and all the various things you learn when you start to pick up Rust more seriously.

> Adam: sorry, Dave, I cut you off.

## Y2 Inspiration for New Heuristic *

> David: No, that's completely, that's completely fine. In general, the way this goes is we get invited to give the talk, and this gets us thinking about the problem again. And we eventually come up with a brand new, never before seen heuristic that was invented 30 years ago, but we didn't know that at the time, uh, it was called the quiescent look ahead in chess.

> David: And we try it, and this is basically the only real fist pump the air sort of moment, where In that.

> Adam: wait, I think you went too fast. So this happens at the DC rust thing, or this is.

## Y3 Heuristic Development

> Felipe: So, we do. We get invited to do the DC Rust talk. And we hop on, we spend like three weeks planning this talk and making slides and our talk is way too long initially and we cut it down and there's a whole conversation of, does our audience want to see this fancy infographic I made? Maybe not, maybe we, maybe we just cut that. And all this time we're talking about this talk and about our project and you look back at the project and you look at your code base and you're like, well we could have done that slightly better, well that's a tweak we could have made and now that we're looking at it because, Dave says, well, if we're going to give this talk, it would make sense to open source our code.

> Felipe: So people can go look at our mistakes. And I'm like, well, I don't want to do that without a read me. And Dave says, and we should probably clean up this horrible spaghetti mess over here, where we have one giant method that does everything. And we could add some unit tests maybe. So just so people don't think we don't ever write unit tests, we don't ever write unit tests.

> Felipe: Um, and so we have that whole conversation and I think that more kicks Dave's thoughts into gear. I'm at the time still like, well, I've really, I'm nervous about giving this talk. I want to practice it more. I want to figure it out. What we act, what we're including. I want this talk to be really good because that's how I think about these types of things.

## End

> Felipe: But there's already like starting to think about what we're doing next in hatreds, and I think that's what inspires the quiescent look ahead thoughts.

> David: yes.

> Adam: come up with the idea. But then you discover that it already exists, or, or what's the.

> Felipe: there's actually a really funny story there. Dave messages me about the quiescent look ahead. We're talking about it.

## AB1 Tim's Initial Involvement *

> Felipe: He calls it the burden hand heuristic, I believe at the time. And we have a whole conversation about how, when, if this gets published, uh, we can name it after him because that would make a lot of sense.

> Felipe: And then I get a message like two hours later that says, I explained the idea to my dad. He says, Oh, that's a quiescent. Look ahead. Yeah. That's used in chess engines all the time. I'm like, okay, that fits.

> Adam: Your dad is a, is a chess engine person? Is that like.

> David: uh, he's a programmer, amateur mathematician, and the world's foremost PetriNet enthusiast. I do not say world's foremost PetriNet expert, there are people who know more than him. There is nobody who loves PetriNets more than he does though. And so various other, all kinds of other programming things. I grew up listening to cautionary tales about how if you're training a genetic algorithm, you've got to remember to include mutations or else you'll get stuck in a local maximum.

> David: It was, uh, yeah, it, you learn a lot through osmosis, even if you're not trying. And so I still, We'll frequently call him up and talk about this sort of thing. And he also attended our Rusty C talk. Uh, so he was, he's always interested in new ongoing programming projects.

> Adam: That's wild. I think it's very, like It's funny to me that you could say like, Oh yeah, and then I remember what my dad told me when I was 12, like, Consider a beam search before you go into a I.

> David: Yeah, but that is actually something that is actually the kind of advice you would have given me when I was 12. But we, uh, for many years did Project Euler problems together. And Project Euler is this computational math competition. Every week there's a new problem that comes out and the problems.

> Adam: them, they're super hard, they're like Yeah.

> David: We're, we're both in the top 0. 1 percent of project Euler solvers, uh, and Felipe can attest to the getting dragged into that as well. He and I have actually solved the hardest problem on the entire site. Took us about a year on and off.

> Adam: Tweez.

> David: uh, we ended up baking a, next time he was in Philly, ended up baking a cake and turning one slice of the cake upside down because that was the premise of this absurd sit problem was, uh, if you.

> David: Take cakes and you slice them according to this rule and you flip them. How many flips does it take for the icing to all get back on the top? Very silly. Uh.

> Felipe: to put it in context. I have 17 product order problems solved and there are, there's 16 that are like. The easy problems, and then that one cake problem. it's because Dave told me about the cake problem, and I became obsessed. I kept talking about it and thinking about it, and I read a bunch of baff olympiad books that talked about the topic slightly to try to figure out why the heck this cake problem could was so hard.

> Adam: Yeah. It's a weird project. Like, I remember getting into it before, cause there was no Advent code. It was before that. And it's like, Oh, it starts with some interesting programming problems. But then like, by the time you get about 30. You realize like, Oh, this person just wants me to learn like number theory.

> Adam: Like this.

> David: Yep. Yep.

> Felipe: About the time the cake problem got into, like, irrational integers and, like, set theory, I was like, I may have been overly ambitious, and I need to get Dave to help me with this, because I do not understand what is happening anymore.

> Adam: Okay. So I, I, I took us off topic. So bird in hand, um, what, what happens?

> David: this was basically the first and maybe only really fist in the air moment. Where you're just, you can't believe how well something's working. We, our, our huge beam search, the one that caught, took days to run, that was a width of 25 million. So we were looking at 25 million positions in parallel. We, and that got a score of 86 points. We got a score of 82 points with a width of 100, 000 with the bird in the hand heuristic. It.

> Felipe: be clear, I did not believe this number. Dave told me this number. I was like, Dave, we have a bug somewhere. That can't be right. It's impossible that this heuristic got that good that fast.

> David: and I disagreed until we ran it for a million. And for a million, it gave us 148 points, which was the largest increase in Tetris history, either in absolute terms or proportionally. Now I am also convinced. That there's a bug in the emulator somewhere that some, some optimization we did, because after Rust DC, we did a bunch of optimizations to make it faster, and I am convinced some optimization we did cause there to be a bug and that bug caused the game to be easier.

> David: And it wasn't helped by the fact that we actually did have a bug earlier on in the implementation that we didn't catch for a while, and it had been giving us false games.

> Adam: So what was the record? And then you got a hundred. What was the jump?

> David: Old record was 66, our record was 86, and this was 148.

> Adam: wow. Yeah.

> David: And.

> Adam: you can verify it, right? Cause you can, so.

> Felipe: a call, and we said, we really, really should have written that script last time. Why didn't we do that? Dave. Very sensibly said because we thought we were done and we weren't going to do any additional work and never ever again visit this project again. And I said, yeah, okay, let's, let's make sure we write it next time. Um.

> David: it takes us about 2 hours to actually input the whole thing.

> Felipe: mind you, every time we make a move, I'm like, this is clearly where we're going to find the bug, right? Like we're just joking about that every few minutes where it's like, obviously this move is illegal and that's, this is not going to work.

> Adam: you make the, you move and then you see, I assume the format of the script just specifies your end of it. Or.

> Felipe: Yep. So you just got a screenshot, but you just got an image that shows where the piece has to go. The shape of the well, essentially.

> David: But it doesn't show how to get the piece there. There's a bunch that require complex rotations to get past tight corners and all that sort of thing. And our script did not include any of that because if we'd done that We would have just written an automatic replay code generator, which we after this we actually sat down and did because that was too much and So 148 points at this point.

> David: There is no way anybody will top that That's beyond any of our predictions for the maximum possible score for this game. It's it's over There's no way.

> Adam: But.

> David: Felipe what happens a week later.

> Felipe: Uh, someone gets an even higher score. And this one's kind of on us. Dave has a friend that he does Advent of code with. Sometimes they're both very Dave hasn't said this, but he's often on the Advent of code leaderboard because he's very good at that type of programming. I blame, I blame his Mathematica skills and his desire to be up at midnight solving a problem.

> Felipe: Um, and Dave is having a chat with his friend. And, did you show him the Rusty Ctalk, is that right? Or did he see the Rusty Ctalk.

> David: Rusty C talk independently and then he messaged me.

> Felipe: Yeah, so this is Tim. They're talking, then says, Hey, I saw your Rusty Ctalk and I actually know how to write Rust really well. So, I made my own version of the emulator. And then he gets 157 points. After Dave tells him that the bird in the hand here is sick. Because, that's just the type of people we are. And then.

> Adam: It feels like your dad should have had a recommendation for this. If you're in a competitive coding contest, don't tell the other people on the lead board your tricks.

> Felipe: We can't really, I can't endorse that because every single time we've worked on a project and we've been doing something really hard and we've talked to someone in the same field, they've been like, Overwhelmingly happy to share whatever it is they're working with in amounts of detail that I.

> Felipe: Consider like actual work. Like it was like, here's what I'm doing. Here's how I'm doing it. Here's what I'm thinking. Let me know if you want me to look at your code type stuff. So we take the same attitude. If someone asks us what we're doing, we're going to tell them in as much detail as we can, because yeah, it's a competition, but the goal is not to win.

> Felipe: The goal is to defeat hatred at its core. Right. And like the break the will of the game, because that's what we're all after. Dave and I now spend the week sitting on various discord chats as 170 gets posted and then 232 gets posted. And we're like, we really need to come up with a better way of doing this.

## AB2 Competitive Coding Context *

> Felipe: The burden hand.

## AB1 Final Resolution

> Adam: Are these all your friend or?

> David: Yep.

> Felipe: is all Tim. And Tim has a better computer than we do. I will, I will give him that part. He's also better at Rust than we are. He is writing optimizations. Like I think this is where he. He's to ask Dave, Hey, I see you guys did, what did we do? What was, this was the priority queue used a priority queue, but you don't need to do that.

> Felipe: You can just do this. And we're like, Oh yeah, I guess we could have done it that way. That would be much faster. Yes. Thank you, Tim. Um, and so he's tweaking his heuristic. He's changing it. He's posting more scores and Dave and I are seething is not the right term, but we're definitely sitting in zoom chats.

> Felipe: We're like, okay, what do we do to like, we have, we can't beat them on like technical skill or on like. We need to do something to change things up. And we got nothing. Like, our conversations are like, Maybe we can do an analysis and do a thing? So, do you remember what day of the week it was? 10 post, um, 232 points.

> Felipe: And we're like, Oh, gosh. Okay. Well, I don't know if we can break the 200 point barrier. And, 12 hours later, New Jade shows up on Twitter and posts a score of 289 points.

> Adam: Oh wow.

> Felipe: We talked to him, we shared our heuristic, and um, he did something radically new, right? He used, uh, an entirely new set of techniques, but basically he posts, he posts his approach and says, you know, alright guys, this is it, this is the definitive score, and we say, yeah, okay, I guess we're done working on Hatress.

> Adam: so what?

## AC2 NewJade's Innovative Approach *

> Felipe: to talk about the UJed approach because you are more able to speak to it specifically?

## AD1 Aftermath and Discoveries *

> David: So, while we were, we started with neural networks and we abandoned it for NewJade's heuristic approach. And Tim also used the heuristic approach. He was just better at it than we were. While we were doing that, NewJade was busy abandoning his heuristic approach in favor of a neural net approach.

> David: But the neural net approach was very different. So, AlphaZero is designed by Google. It's designed by people who have millions of dollars of hardware. There is another and objectively better algorithm for neural net learning of chess that was developed by a Japanese chess, Shogi, enthusiast. Shogi does not have anywhere near the resources that chess and Go and so this is the algorithm. It's called NNUE. It uses sparse neural networks to dramatically accelerate how much effective compute you have. If you have a huge neural network, but 99 percent of the inputs to that neural network are zero, your network is effectively running a hundred times faster than it otherwise would be. And he used this to make a, a world record setting Shogi program.

> David: And the Shogi program, I have to, I have to see if I can find the name. The Shogi program has a name that comes right out of anime. It's called the End of Genesis TNK Evolution Turbo Type D. That's the actual name of the program. And it's, we had never heard of it. This came out in 2018. We had never heard that this was a possibility.

> David: AlphaZero got all the publicity. And this, we were searching. We were looking for papers on this sort of thing. We, it.

> Felipe: We just never hit the right keywords for it.

## End

> Felipe: Yeah. We looked, but we didn't know what we were looking for. We were just like, how make network fast?

> David: And, so this is a technique known as NNEV. And, we hadn't seen it, but apparently it had gotten more traction in Japan, presumably because all the papers were written in Japanese. Nu J did know about it, and he successfully used it to overcome that problem of scale that had so defeated us for AlphaZero. He had a beam search still, but instead of manually tuned heuristic, he had an automatically trained neural network and he used what he didn't use the phrase But the closest English equivalent would be deep Q learning He used that to train the neural network such that the beginning of the game was one and the end of the game was negative One and everything else was just scaled based on that. was an incredibly elegant approach We later verified that that approach by itself wasn't enough, wouldn't have been enough to get the record. But that approach, plus the quiescent look ahead, plus the bird in hand heuristic, was enough to get 289 points. And at the end, he said that while obviously he would be thrilled to see anybody take the record higher, that he would appreciate, if anybody did, he would appreciate some originality.

> David: Something more than just copying his exact method. He wanted to see something different. New, and we looked at this and we thought, we don't have anything new. And so that at the time, that is where we left it.

> Adam: Um, but, uh, but you said at the time, so That implies that.

## AD2 Implications and Discoveries *

> David: Yes. So we have, we have since in the same way that preparing for the Rusty C talk got us talking about the problem again, when you messaged us that also got us talking about the problem again.

> Adam: Oh, wow.

> David: we started looking, not necessarily a new approach, but a new way of analyzing the data we already have.

> David: Okay. And we actually have a graph of what are called loops. Now, in theory, if you could have a position in Hatris, and then get back to that same position, you could run forever. And to prevent that, the Hatris algorithm has a built in loop prevention rule, which, if it sees that you're going to get to a well that you've seen before, it'll give you some other piece so you can't get there. New Jade's 289 point record was also the very first record to ever discover a loop. And soon after, Tim discovered his own loop. And soon after, we discovered some of ours. And these were moves which If that loop prevention rule wasn't there would get infinite points. You could just play forever. Yep. And so then the question that we've been asking ourselves for the last couple of weeks, and what we've been investigating is, how many loops are there?

## AD2 Loop Discovery

> David: And what's the structure of these loops? What is, what kind of well leads you to a loop? Because obviously if you can figure out that, You are a very good way towards understanding the game entirely. And so, we've been working on that. We found a lot of loops. We found hundreds of them, in fact. And we found some pretty solid evidence that 289 is not the maximum.

> David: In fact, right now, we hold the maximum. We hold the record again at 366 points. Um, We, we got, we got that back as part of.

> Felipe: did that.

> David: code. We thought, well, if we're going to open source our code, we've got to prove it works, don't we? And so, we've trained up to 366. We've gotten some records. But, more importantly, we found some very interesting ideas about the topology of the game.

> David: At first we thought it was a GameTree, then we thought it was a GameAcyclicDirectedGraph, and now it's still a GameAcyclicDirectedGraph, but it's more, it's historetic as well. It's based on not just where you are, but the path you took to get there. We made some interesting discoveries about the topology of this, and we are writing another blog post about it, and uh, thank you for sparking this again, because we hadn't been working on it prior.

## End

> Adam: That's awesome. I didn't realize I was, I was involved. It's funny. Cause you guys, I should tell you that, um, I, uh, like I have a little. Program that I built to do background research. Cause when I go to interview people, I always spend like clicking links and reading it. Right. And I decided to like throw some LLMs at this and try to make a timeline of things.

> Adam: Right. Um, and so I, I did that. It kind of consumed your blog and put together a timeline. You guys have written a lot. So it put things together and then looked at the hatred site, pulled some new J gists and whatever. And it was like, here's the timeline of things. And you guys sent me one and yours ended at one point.

> Adam: Right. And then this one kept going and said like, Oh, you got to 366 and you know, there was a loop text or whatever. I'm like, they didn't cover that. Is this thing like hallucinating? And then I went and checked like, no, it's on, it's on the scoreboard. Like what's going on? Um, Interesting that, that, uh, I don't know what to do with that.

> Adam: It's, I've never been, but.

> David: That that was that the LLM analysis was right and her outline was wrong.

> Adam: yeah, well, I mean, I don't think yours was wrong. I guess off that at a point. Uh, yeah.

> Felipe: We weren't sure when we were discussing this, how clear the concept of the loop would be to a verbal only audience. So we talked about whether that was something we wanted to include or not.

> David: and if you want to cut this whole section out of the podcast, that's totally fine.

> Adam: I mean, I think it's important that you, yeah, you regained the top. The loop thing is complicated, right? So you guys needed to find a new i score where when you reached a point of looping that you were forced to take different paths. You had to find like parallel paths that both win or.

> Felipe: There's, there's, there's two topics that have gotten muddled here. Uh, one, we got the highest, we got the high score again, but that was using new day's approach. We just made it open source implementation of it.

> Adam: Oh, I.

> Felipe: when we were testing it, we accidentally went over the phase transition barrier. So the way the machine learning works, right.

> Felipe: We've gotten 200 points. We said, we'll do one more generation. We'll get to like two 80 and then we'll say, Hey, this works. This gets like two 80, put it out there and say, anyone wants to use it and use it, but a jump from like, whatever, 200 points we were at to like, what in this, what is our core at 360.

> David: You know.

> Felipe: And it just, like, leapt all the way up there in one generation, essentially. And so, when we published the open source implementation, we included, Hey, we got the record, here's the record we got. Um, without, but there's no fundamental theory change in there, right? That's not.

> David: the big the big breakthrough we did make however is prior to us There was a reason everybody stopped at 289 and that's because none of our emulators could handle The loop prevention rule, we all wrote our emulators, assuming that that rule didn't exist, because that rule was very, very time intensive to check if you have to go through the entire history.

> David: And if you have to store the entire history of your well, just to find out what piece the AI is going to give you, that's going to take a lot of time. And our big breakthrough was figuring out a way of doing that quickly. New Jade, for his record, had to splice things together by hand after looking at his output and seeing the loop visually.

> David: I assume he has some kind of logs that work much the same way we do. But his emulator couldn't handle going any further automatically, and he Understandably, didn't want to babysit it and do loop splicing to construct a further game because that would just, that would take way too much effort. And so our, our big contribution when we made it open source was we did find an efficient way of doing that, which allows us to start going further again.

> Adam: Yeah, that makes sense. And then the loops is, is a totally.

> Felipe: that, that's what we're exploring right now, is we're doing a deeper investigation into loop behavior inside the hatred scheme tree, right? Because, fundamentally, we think, if there's going to be an X breakthrough, and we're pretty confident there is, The solution is going to lie along the lines of exploiting the behavior of loops to maximize the size of the loops you engage in and how long they last.

> Felipe: Because theoretically you could get a very high score if every single state is loopable by just looping back to the very beginning of the game and getting a different piece and then doing that again and repeating that ad infinitum until you had some absurdly high score.

## AF Future of Hatris and Loops *

> Adam: So an interesting thing is, um, I think you guys wrote about this somewhere. So hatreds is like adversarial and then you guys are using some sort of search to like outsmart it and then, um, like what's next? Is there, is there a greater angrier version of of.

> Felipe: I think our conclusion was no and the reason for that is the interest in hatreds comes from the emergent properties of the very specific rule set you. If you tweaked any of the rules, you would not get the same emergent properties. It would either be too simple or too complicated. Like, it would just be impossible to get a score, or it would be trivial to continue to get an incrementally increasing score.

## AF1 Future Implications *

> Felipe: If you begun to make it eviler, without, you would have to complicate it in some way that would make it less complicated. Interesting computationally, right? So we talked about like, Oh, you could write a AI that who's the primary objective is to give you the worst possible piece, considering all possible pieces that could be given.

> Felipe: You could write any number of things that do this. It wouldn't be, it wouldn't have the same type of challenge, right? This happened to have a lot of emergent property. Um, I think we talked about it specifically. If you wrote an evil or a version, you could use a machine learning algorithm and it'd be great.

> Felipe: And then you would have to update that machine learning algorithm every time someone came up with a better solution. And so you wouldn't have a static. Okay. Extra evil hatred, you would have a continually evolving monster. And that's just not a thing that is easy to like computationally train against or build a system against.

> Felipe: And it's just not as enjoyable. We think. But who knows, maybe someone out there is working on it right now and they'll come up with that. And we will be like, Oh yes, this is a thing we have to engage with.

> David: it's, it is entirely possible, it just didn't seem, it didn't seem fun. The Hatris AI, the adversarial program, is very simple. It is a very simple one look ahead minimax. It's elegant in that sense, where it, the, it is very understandable. Not just us, not just NewJade, not just Tim, but actually a couple dozen people if you search Hatris on GitHub, have made their own emulators over the years.

> David: And that's because it's pretty easy to make an emulator. All things considered, it's hard to optimize it, it's hard to make it fast. The basic idea of how the piece selection works is pretty simple. And the fact that such a simple rule can give you such adversarial behavior. When I first played it, my score was zero.

## End

> David: I didn't, I didn't get a single line my first.

> Adam: You too. Yeah.

> David: Yeah. And the fact that you get something that hard out of a minimax, it's that simple. That's cool. That's really interesting. In a way that piece selection via a neural network. isn't. It wouldn't, it wouldn't be that fun to tackle as a problem.

> Felipe: It's already not fun to play as a human being. Right? So like the interest is definitely in like, can I solve this as a puzzle?

> David: mean, take an extreme example. Suppose your p selection algorithm was partially based on an SHA 256 hash reversal. You could trivially easy, you could make it trivially easy to stop machine searches by just including the results of that SHA 256 hash. And let's say you have to reverse eight zeros or something, something that takes a second.

> Adam: yeah, yeah.

> David: You have now completely stopped the fast machine emulators from doing anything. But that's not.

> Adam: It's not.

> David: make it more interesting. That just, it makes it harder, but it's not, it doesn't make it, it doesn't make it smarter.

> Adam: Like what? Look it. If you, you completely solve, um, Tetris, in terms of minimizing possible scores, somehow, and then you somehow make a game that always selects the move that will minimize the possible high score across all possible plays, or, or something. I don't know how.

> Felipe: think you get it. I think you get a field's metal for your math ability.

> Adam: Yeah, I don't know how you would convince me, like, if.

> David: That would, that would be amazing. Uh, if you figure out how to do it, let us know. Because if you figure out how to do it, we can just put a minus sign in there to figure out where to put that piece to get the best possible outcome.

> Adam: Yeah? Okay, uh, this, I was, yeah, I was trying to think of how you could have something deterministic, but, uh, yeah, but.

> Felipe: there's been a bunch of playing around with how you designed the algorithm and what rules you use for it, and I think for a while there was an option, just like different versions, and I think, I think we discovered this. If you change the piece selection order, you can totally change what the results are.

> Felipe: But most of the different piece selection orders don't have the same emergent behavior. It just happens that picking more pieces in this order is what allows this to behave this way. Is that right, Dave? I remember having a conversation about.

> David: yep, yep. There's a, if, if the So the, by default, if, as a tiebreaker, it's S Z O I L J T. And if the O is after the I or before the I, forget exactly where the O has to be, but if you change where that O is in your default tiebreaker, suddenly infinite loops become trivially easy to find. It's, it's very much a knife's edge sort of algorithm. And that's why we enjoy it. The full deterministic variance that you're talking about would be fascinating. We could actually make such a variant for a small enough well by just completely exploring every possible game state. But we don't know if this is an NP complete problem. If it is, then there's no way to do it fundamentally faster than checking every single.

> Adam: Heh.

> David: state.

> David: Maybe it's not. Uh, maybe there is some fundamental improvement that's possible, but if so, we do not have anywhere close to the math skills to find it.

> Adam: And then it's like, when it needs to select the next piece, it's like, hold on for 100 years while I play for every possible decision.

> David: Exactly.

> Felipe: has store all your results. It's fine.

> David: Yeah, so I'll, I'll tend to the 23rd possible positions. Just to put that on your, on your yada yada byte hard drive and you're, you're good to go.

> Felipe: I think that I think Amazon has a thing for that now, actually.

## AH1 Lessons Learned from the Project *

> Adam: um, I'd like to talk about the greater, um, things you've learned. You know, so like looking back on this, um, this project, uh, yeah, what have you learned? What should people learn from your experiences? What advice do you have? Um, do you, maybe one of you could start and give us what, what we should take away from this.

> Felipe: You can read any paper you want. Um, when we started this project and we were looking at the alpha zero stuff, I was like, There is no way on earth I can understand what this paper says in any capacity. And it turns out that, like, if you just read the paper, and then Google every single term you don't understand, and then talk to someone who understands it a little bit more, you can build an understanding of it.

> Felipe: And, it sounds silly, but, like, it could be a paper on an unfamiliar topic, and you can learn enough to be dangerous. And so you Just can't get scared by the fact that it has citations and is in a PDF form and someone has a doctorate that wrote it. Because it is possible to read the paper and learn it. Dave, you got one?

> David: Yeah, I would say the converse of that would be write down and publish what you know. Even if nobody's interested, even if you don't think anyone's going to read it, just publish it. And our second blog post concludes with an observation we made.

## AH2 Lessons Learned from the Project *

> David: Our current approach, holding the world record, is based on New Jade's approach.

> David: New Jade's is based on, on Tim's. Tim's is based on ours again. Ours is based on New Jade's again. New Jade's approach, for 32 points, all the way at the beginning of our involvement, he actually did not come up with the idea of using a beam search for hatreds. That was another programmer by the name of 3Pipes. 3Pipes, sometime in 2019, for a class project, decided to write a hatreds solver. And he made an attempt at it. He extracted the hatreds emulator from the original JavaScript rather than writing his own, which, very interesting approach. He made a BeamSearch implementation, and it didn't get very far. He got a score of 1617 points. He finished it for his class. He never touched it again. He moved on with his life. But he wrote down what he did, and he published it online. And New Jade found it in 2021. And that's what gave him the idea to start the beam search that led to his world records, and that got this whole thing started off.

> David: The fact that it all, it's not all about flashy thousand word blog posts, or anything of the sort. It's just about coming up with some idea, implementing the idea, and then telling people if it worked or not. That, hatred does not matter, in a very real sense. This record is completely irrelevant. Nobody but us cares. The concept of kee of keeping a continual chain of knowledge going, of reading what other people have done, and then writing down what you've done differently and what you've done the same, and whether it worked, and passing that on for the next person, that's something that's universal, I think.

> Adam: That's, yeah, that's an amazing story. Wow. I love that. What about, um, yeah, is something to be said for the collaboration between you two or the collaboration with people online?

> Felipe: I think the, it boils down to, if you're working on a project and you are not the expert on the project,  there is a large community of people somewhere, or a small community of people somewhere, who's probably thought about this problem before. They probably put time and energy into this problem before.

> Felipe: It is almost certainly someone's pet project, and you will know who that person is because you will go online, you will search for this, and they will own all the Wikipedia entries for it, or they will have posted a giant PDF that explains in detail why they spent six months working on the thing, or they will have written tens of thousands of words about it. And you can find that person's email or Twitter or LinkedIn and you can message them and get in touch with them. And they really want to tell you all about their project, what they're working on, the details. They want to share every little bit of it because they are passionate about this thing. That's why they've spent all this time and energy on it.

> Felipe: And they're delighted that someone cares. And so if you show up and you send them a nice message and you say, Hey, I saw your post about, Oh, let's say track mania. I see you tried this on track mania and we're trying a similar thing. And I was curious about your approach. They will reply to you. And if they haven't touched this project in three years and tell you as much as they can about it. And those types of like interpersonal connections with other people across communities, working on things. Is, ties into the idea Dave just gave, but I think it's even more fundamental in the fact that like people who care about projects are happy to share their knowledge and if you just seek them out, they will share it with you freely, happily, without any particular complaints.

> Felipe: And the worst thing you get in those situations is you email someone and it turns out they've not touched the project in a decade and don't know anything about it anymore and you're like, so what did you do for this? And they're like, I don't remember, I was in college and I haven't done anything with it.

> Felipe: Or they don't reply at all. But I have not once sent an email to someone who was, who'd worked on a project. I got a reply of like. Who the heck are you? Why are you contacting me? Leave me alone, right? Like, it's always been At worst, silence.

> Adam: That's, yeah. That's a great lesson to learn. There must be something as well, like, you guys both have writing aspirations, and I know, like, writers always talk about just, like, putting in time. It feels like you guys put time into these projects, like, more, more than might be reasonably expected.

## AJ Balancing Passion and Practicality *

> Felipe: We have a problem, and the problem is that we don't care about practical applications,  but we really care about, like, winning problems. And so, what winds up happening is there's this push and pull where, like, I will get busy with life, but Dave will still be thinking about the project, and so he'll message me a bunch about it, and so I'll still be kind of in the loop.

> Felipe: Um, and then Dave will get busy, right? He has to run Iron Man, swim 8, 000 miles, finish his PhD, and I will think about the project. I'll write a bunch of stuff, and I'll send it over to Dave as I'm thinking about it and noodling about it. And so as long as one of us is still thinking about the project, the project is still alive in some capacity.

> Felipe: And so it sort of keeps going in the background, right? It, there are phases where the project is all consuming, where we are sitting on a call at three in the morning working on it, but there's also a lot of phases where it's just like, we switch, we swap a couple of messages back and forth and Dave says, I Mathematica thing and this is what I got.

> Felipe: And I say, Well, that's neat. I'll talk to you about it in a week.

> Adam: That's awesome. What haven't we covered, guys? This has been amazing. I think we've covered a lot of it, right?

> Felipe: I think we've covered most of the outline.

> David: Yeah, I think we got through the chronology of it. I.

## AK The 300 Pictures of Water Project *

> Adam: What was this thing, like, you needed 300 pitchers of water?

> Felipe: Oh, so we were talking about projects that we've worked on. Right. And, uh, one day I was walking through some natural preserve with my wife and we were arguing about whether ducks were wet because they have the waterproof feathers, and I don't remember who took what side of the argument because it was completely irrelevant, right?

> Felipe: But I made some offhanded joke along the lines of like, I would email you every day with a picture of something wet so that we can calibrate properly whether a duck is wet or not. And so I go to Dave and I say, I have this gag I'm running and I absolutely need 300 stock pictures of water or things that are wet.

> Felipe: And Dave doesn't ask me why I need this. Dave doesn't ask me where, why, what is the urgency on this. He just says, I'll write a scraper and we'll get you 300 pictures of water. And so I now have running on some server somewhere, um, a project that emails me and my wife every day a random picture stock image of something That says this thing is wet and it's mostly pictures, stock images of like water or ducks or that type of thing.

> Felipe: But like, Dave just hopped on a call with me and was like, yeah, let's figure out the scraper to get you these images you need for undefined reason. That will in no way change anything.

> Adam: That is awesome.

## AL Random Side Projects and Learning *

> David: mean, there are all kinds of random side projects like this. A friend of mine once asked me, Hey, have you noticed that there are more truck crashes lately? And this led us to spend three weeks trying to track down national crash, truck crash statistics over the last 15 years, state by state. We actually did contact a number of state Department of Transportation's.

> David: The statistics for this that are publicly available are. Awful. You, this question basically can't be answered with publicly available knowledge. I sent a message to my friend partly through this, with a whole list of what we'd learned so far and which states had available statistics and which didn't, and then sent, we'll keep you posted, whether you like it or not. He tried to get out of it by saying, you know, I realize that there is a bit of construction near me, and that a certain section of the highway has no shoulder and that might be causing more crashes. No, it was too late. This is the sort of thing that we just do, and 90 percent of it never pans out, but we'll spend three weeks just working on random stuff like this.

> David: And honestly, it's good training.

> Adam: That's.

> David: I would put it if I were really concerned about practicality. If I were really trying to justify it in that way, it is good practice, picking a project and figuring out who to contact about it and figuring out where to look. It helps. Even if it's something that you never end up publishing, even if it's something that doesn't really matter, even if it's based on a faulty premise.

> David: There were, there are worse ways to spend time.

## AM Importance of Publishing Work *

> Felipe: And I will say in the publishing things anecdote, Dave almost solo worked on a project that did Word2Vec for medical papers  and was it medical or was it material science.

> David: It was medical.

> Felipe: wrote a da Yeah. He wrote a, he wrote a database that was able to connect papers and figure out which papers had interesting correlations.

> Felipe: And he showed it to a bunch of people who were experts in that field. And they were very impressed and he never did anything else with it. He didn't publish it. He didn't write about it. And I think a year or two later, someone came up with. It's basically the exact same product marketed it and did very well with it.

> Adam: Ow.

> David: exact same Word2Vec, exact same NIH, abstract database. It was.

> Felipe: you, if you do a thing, write about it, publish it, put it out there. People want your thing.

> David: it was very frustrating to see this being, getting news articles, and knowing I had the exact, that exact thing. And this is one of the things that, Things that led us to start our blog actually is experiences like that where we did something cool, and we have no proof. There is absolutely no way of indicating that we did it first and no reason for anyone to suspect that they weren't first because well, they did a Google search, nothing showed up. That's the sort of experience that led to us making our blog. We thought, This blog, this will give us the excuse to do short projects and publish whatever it is we happen to be doing. And then we did not do that, and.

> Felipe: I would say, don't check the blog looking for short projects.

> Adam: Ha!

> David: We have one or two short projects on there, they are not the majority.

## AN Similar Experiences and Reflections *

> Adam: I have, like, I have so much similar, like, I was telling you, like, I built this thing to do research for me  and put together a timeline and, like, it's just a bunch of Python stuff on my computer. And then, uh, you know, like, Um, OpenAI came up with their like deep research thing and you can't use it, like pay 200 a month and I'm like, I want to try this because I'm pretty sure that I have like a Python script that does a janky version of the same thing, uh.

> David: For free.

> Adam: for free.

> Adam: Yeah, and it's like, I mean, I'm not, I'm just calling their LLMs to summarize it, but, but whatever.

> David: still much cheaper though. Heh.

> Adam: Yes, yeah.

> Felipe: So what we're telling you is write that up and put it in a blog post like today.

## AO Closing Thoughts and Future Plans *

> Adam: yeah, had it so many yeah, so many times. Um, has been awesome guys I feel like we've covered a lot of the stuff and Yeah, so I will make this into a podcast episode somehow and I'll let you guys know when it's coming out Which would probably be Like, March 2nd. Uh, wait, let me look at my calendar.

> Adam: But I'll keep you posted. Uh, what are you guys working on now? Anything fun? March 3rd, I believe.

## AP Recent Projects and LLM Concerns *

> Felipe: Well, we just.

> Adam: of the month.

> Felipe: we just published an expose on large language models being used to a backdate forum post, which. It's a particular interest of Dave's. Um, he got very riled up about that. And.

> Adam: It was on Hacker News too, right? Like, you guys are No.

> David: Uh, that was That was interesting when you see a post dated to 2007 that starts with Thank you for your inquiry. As a large language model developed by OpenAI In 2007 that's a, that's a Rightful concerning, and so we, we tracked down, we scraped the entirety of Physics Forums. We even had a soundtrack to listen to while we were writing this blog post.

> David: And the lyrics of.

> Felipe: we, but that was like 90 percent him.

> David: yes, uh, but the, but the thing is the 10 percent he wrote was turning my angry rants into something actually readable and understandable. So I think it's still fair. At any rate, uh, listening to a song on YouTube in the background and the lyrics of the song go. Can you provide a topic or theme for the lyrics?

> David: For example, something like a day at the beach, a street party, or a journey through the city. This will help me create a more focused and engaging song for you. Those are the lyrics, and it was sung, put to mute, put to some smooth jazz. Uh, I was listening to that while writing this. It's, it's a bit scary knowing that either I happen to stumble on the only instance in which forums are backdated with thousands of LLM posts, or I didn't happen to stumble on the other only instance.

> David: And this is happening to other forms elsewhere, and I think the latter is more likely. I think it's not just that the current stuff is getting flooded with LLM generated, uh, text. I suspect archives are as well. At the very least this was, and this, this worried me. You would not confuse our writing for LLMs at the very least. For better or worse, the stuff we wrote is stuff that has a human level of chaos and disorganization to it.

> Adam: I like your, you're writing, even your outline, uh, had some funny moments in it, which is not something you expect from a, from an outline. Uh, um, there is, I can't recall, but there is a science fiction book where, um, there's something to do with time travel. But one of the like giveaways of it is that all these books are written by Jules Verne.

> Adam: And it's because he was one of the first people to have the time travel machine, and he would go into the future and like, get a book, and then take it back in time and publish it under his own name.

> David: Huh.

> Adam: So it was like.

> Felipe: remember this.

> Adam: I don't know what book it was.

> Felipe: Yeah, I've definitely read that concept.

> Adam: yeah.

> David: I love the idea. I would read that book if I knew what it was. I'll have to.

> Adam: that was not an important part of the plot, it was like a small.

> David: but, but still it's that pretty, that's pretty entertaining.

> Adam: yeah.

> David: Maybe, maybe these LLMs are, have figured out time travel. Who knows?

## AQ Conclusion and Farewell *

> Adam: There we go. Alright, well, I think that's it then. This has been awesome, guys. Uh.

> David: Yeah. Thank you for having me. Good luck with the editing process. I don't envy you that.

> Adam: That was fun! It's one of my, uh, Fun little projects, I guess.

> Felipe: Awesome.

> Adam: And, uh, yeah, have a good weekend. And thank you so much. And, uh, yeah, stay in touch. Uh, you guys are, I'm certain you guys will be up to many more interesting things. Uh.

## Y1 RustDC Talk

> Felipe: You can stay posted because I do think there will be hatreds news from us some point in the next month.

> David: we'll see if we can, if we can get this finished. What we're doing finished before the podcast comes out. That would be, that'd be something pretty neat to, uh, you know, maybe even publish a new world record if we get one by then. Uh.

## AS Exploring Loops in Hatris *

> Adam: so what's the, like, um, yeah, explain it to me. Uh, what's the topology? I don't understand.

> David: uh, can I share my screen because.

> Adam: you can in this. Maybe, can you? I know.

> David: I'm not sure a way of explaining this that doesn't involve sharing my screen at some, yeah.

## AT Heuristics and Potential for Improvement *

> Felipe: So the core idea is that there's a lot of loops. There's a lot more loops than anyone speculated. There's a lot, lot of loops and are out. And the heuristics, even the best heuristics right now are garbage. They're terrible. They're absolutely awful.

> Adam: like the heuristics you guys were using to estimate the.

> Felipe: all, all the heuristics, all the, all the machine learning, it's all bad.

> David: the heuristics that we've used to get the world record. And this was actually a huge breakthrough because previously our big question was, well, how do we improve heuristic's pretty good. It's actually kind of liberating to realize, no, no, it's not. It's not even close to good. If you, if you have a chess engine and the chess engine is playing without a look ahead, just playing the best move that comes to mind, it's That chess engine is playing at roughly a master level. Some of them even play at a low grandmaster level without lookaheads. So, a world, Magnus Carlsen could beat it. Mo the vast majority of chess players could not beat it, even when it's not looking ahead at all.

> Adam: just heuristics. Like it's just estimating like, Oh, you keeping my queen is good.

> David: exactly. When it's just using that, it still plays at top human level. When we tried our network with the same no lookahead, It got a score of 1.

> Adam: I see. So it's like.

> David: yeah, that's, that is, uh, that's not good.

> Adam: because everything's based on if you could estimate which paths are valuable, right. But you're saying it's actually pretty garbage at that.

> Felipe: It's really, really garbage at that.

> David: Exactly. But, that's where the hope comes in. Because that's where the possibility comes in of improvement.

## AU Final Thoughts and Break *

> Adam: Listen, I have to pee. I would love to see whatever you want to show me, uh, but I don't think we can do it in this. But I, but I do have, like, more time if you want to hang for a minute and show me something. I would be super honored.

> David: yeah, sure, I, I'd love to, uh, I can show you a graph that will not.