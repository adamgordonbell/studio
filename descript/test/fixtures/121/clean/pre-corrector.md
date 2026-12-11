# 121

> Adam: All right. Yeah, so I have, like, a lot of notes. But part of this, um, I might, uh, I might,

> Don: Uh, how
> Adam: have you repeat some things verbatim, but hopefully a lot of it is more casual.
> Don: right, sure. Like verbatim? Like you want me to read all the thing, like a script?

> Adam: Yeah, some parts. Yeah. Okay. Let's-- We won't worry about that to start with. So we are started. Hi, I'm Adam Gordon Bell. This is Core Recursive, and today I have here Don.

> Don: Hi, I'm Don. I'm here.

> Adam: You, you are definitely here. Um, let me look at these levels. They seem okay. But mine, mine is louder. So, um, remember, uh, do you remember Don in a box?

> Don: Yeah, no, I remember the Don. It, it haunts me at night.
> Adam: Tell me, what was it?

> Don: It was if you could, uh, replicate my, my thinking processes enough that you could put my brain in a box and just like kinda scale up my brain like, like a Kubernetes cluster or something, just have a whole bunch of Don in a boxes.

> Adam: Yeah, yeah. I feel like it's-- 'cause we were working together, and I read that super intelligence book, and this was a long time before all the, uh, crazy AI world that we're living in now.

> Don: It was really, it was like, yeah, it was like 20 years ago.

> Adam: It felt like kind of ludicrous, but I remember I was always talking about it, and you'd be like, "Hey, well, what happens if, um... Yeah, like you can have Don in a box and give me a ticket, but after a couple, then I'll be pissed off and I won't wanna work." And I'm like, "Well, we'll just reset you every day back to the original state." And it's funny 'cause we kind of, in some ways, have Don in a box right now, right?

> Don: Yeah, I feel like, feel like your, the Don in a box, um, analogy is very close to what they did with "Severance," right? And that became a very popular show. It's like, what if you could like just stick a person and have them work away?

> Adam: I mean like Claude and like ChatGPT, it's like it only has... I mean, not, we don't know that there's really a Don there. Like there's no, there's no there there. But it's like they only have a attention span that's so long. Like they're able to complete tickets, but like you can kind of like wipe out their state, so they never,

> Don: Remember...
> Adam: they never work long enough to like get frustrated or... Well, I mean, frustration's a human emotion. I don't know if that's necessarily gonna happen, but...

> Adam: Well, to-- I mean, sometimes they, uh, they like voice frustration, like whether they feel it or not, or it's just like what they're trained on, where it's like I'll be trying to get some ticket done and Claude Code will be making a change, and then it will be like, "Okay, well, should we just write that down and save it for later?"

> Adam: I'm like, "No, no, we're doing it now." It's like, "Well, we've done a lot." And it's like, it's, it's kind of like-

> Don: I know, but how much of that is you like reading into it? How much of it is just trying to make a helpful suggestion?

> Adam: It's true, but it feels like frustration, right? Whether it's like trained, um- Like whether it experiences it, I'm not clear. But it fee- it feels like...

> Don: Seems like that is gonna kind of drift down to a philosophy rabbit hole.

> Adam: So let's not do... Okay. So I've been sending you, um, some links. I've been talking to everybody, it seems like, about, about AI and LLMs and the companies around it. And actually, I don't wanna talk about the philosophical stuff. I wanna talk about like kind of the nuts and bolts of how these things are built.

> Adam: Um, yeah, so what did you think of, of what I sent you on your phone?

> Don: Um, not surprised, um, by a lot of it. It seems, uh, it seems to me that it's a pretty familiar topic that people have been discussing. Um, I think a lot of people saw this coming. I know, like, that leaked memo you saw, you sent me the, the leaked memo from, from Google, and I know that a lot of people kinda were like, "Oh, wow."

> Don: They're like, "This is surprising." It's like, it's not really surprising to anybody that's been, like, keeping track of it. You

> Adam: yeah.
> Don: know what I mean? How did this catch people off guard? It's like, I don't know.
> Adam: Okay, let's set it
> Don: Yeah. up.
> Don: Cue me up here.

> Adam: Yeah, so I wrote this out. You can change-- Try reading it. If it doesn't make sense, then,
> Don: Uh, we can change it, but like... Okay. We're gonna go-
> Adam: Go through the... Okay,

> Don: a, take my honest feelings on it or? Because I, I think that, um, AI company's been overvalued for a long time, and the fact that they haven't built any safeguards into trying to create their walled gardens is not necessarily a new concept, especially in the internet age.

> Don: I think, like, the corporatization of the internet has tr- has seen this happen over and over again with previous technologies, right? Where, like, a cor- a corporation will come in and they'll be like, "We're gonna make this new technology, and we're gonna make it so only we can use it," especially like Sony with that, uh, trying to lock down DRMs on, like, readable CDs and s-

> Adam: wait, though. So yes, we want to do this, but not yet.
> Don: But not yet. I'm jumping the gun at all that.

> Adam: Yeah, yeah. First we're just gonna set it up, and I, I wrote it out, but, um, you might wanna... Can you read this? Is it too...

> Don: Yeah, no, no, I can read it. I got my contacts in.

> Adam: So this will just be our setup, and like may make you seem like you know less than you do. If so, we can change it. Um,

> Don: Derpa derpa doo.

> Adam: eh, but I just wanna set up like, hey, we don't know what these quotes mean, and we're gonna explain it over the course of things.

> Adam: So let's go through this. Okay. So hi, I'm Adam Gorbel. This is Core Recursive, and today I have Don.

> Don: Yeah, so, uh, Adam's been obsessed with AI and LLMs for, like, way too long. He keeps sending me tweets and articles. In fact, he sent me, like, a bunch just, like, last night. Like 10 o'clock too. It wasn't, it wasn't early. It was late, it was late, and I'm like, "What is..."

> Adam: Time for Adam to read complicated reports on-
> Don: So, uh, I d- there were something about AI, billions of dollars, some Chinese lab

> Adam: Yeah, DeepSeek. I'm obsessed with DeepSeek right now.

> Don: Sure, yeah. So yesterday you sent me things. Um, I didn't look into them too much. Uh, I thought that, uh, maybe you could walk me through some of them. Um, the first one was a video clip. Uh, s-some guy I didn't recognize talking about something called Spud.

> Don: And, uh, yeah, I suppose he's, what? Some big, big wig in AI.

> Adam: Yeah, yeah. So, um, why don't you read... Yes, so it was a video. So basically, OpenAI has a new release, and so they're out, like, pumping it up.

> Don: Yeah.

> Adam: And the thing I sent you that I thought was super interesting was this quote from Greg Brockman, who's the president, uh, of the company. And here, why don't you read this?

> Adam: This is what he said here.

> Don: Okay, so h-he said, "I think of Spud as a new base, a new pre-train, and I'd say it's like we have maybe two years' worth of research that is coming to fruition in this model." And I have no i--

> Adam: This part is actually you, so you get to improvise this.

> Don: Uh, sorry, you want me to do that again? All right. Okay. He said, "I think of Spud as a new base, a new pre-train, and I'd say it's like we have maybe two years' worth of research that is coming to fruition in this model."

> Don: And I have no idea what those words mean. What's Spud? What's a base? What's a pre-train? Two years of what?

> Adam: Yeah, yeah. That's kind of what I want to get into. It's, it's a challenge sometimes because sometimes explaining anything is hard, right? Like, you want to tell somebody something, but, like, it's a small part of, like, the bigger opinion you have. And to, like, to explain this first, you need to explain that and that.

> Adam: It becomes
> Don: a

> Adam: like a tree- Yeah ... right? Yes. So we'll get into that. Uh, and what was the, the second one I sent you?

> Don: Uh, the other one was older, um, a leaked memo from inside Google, three years old. A line you had highlighted said, "We have no moat, and neither does OpenAI." And, uh, I... Moat? Like, what's... Why are they making castle analogies? You sent me a guy bragging about a thing called Spud and then a Google memo about a moat, and I don't know what either is talking about or whether they're talking about the same thing or completely different things.

> Don: Why don't you, uh, why don't you, uh, extrapolate on that?

> Adam: Yeah, yeah. And then, like, I mean, I feel like you kind of... You know what emote means and...

> Don: I do. I do know what a moat means.
> Adam: It's just, it feels like, uh, obscure

> Don: It, it... They're creating walled gardens, right? So, like, they're like, "Well, hey, you know, we're making this thing, and we've got billions and billions of dollars in, uh, in funding," but there's nothing that stops somebody else from just doing this thing.

> Adam: Yeah

> Don: Which is, like, the whole core of what the internet was created for, like way back in the day, right?

> Don: It was just a bunch of people figuring things out. Everything was open. Then, you know, corporations moved onto the scene, and all of a sudden it's like, "How can we monetize and make walled gardens and force people into our ecosystems?" I don't know if you remember ColdFusion, but that didn't work out very well, you know what I mean?

> Adam: website building or the-
> Don: uh, the, the actual code, CFM. They're Yeah, yeah.

> Don: like, "Hey," Macromedia's like, "Hey, we've got a proprietary language that's our own thing, and you have to pay money to us to use stuff in this language." And it didn't last very long 'cause people just made an open standard, right? Like HTML was an open standard.

> Adam: I think you're so right. Yeah. And it's like, um... Yeah, 'cause the internet is very, uh, is very much not about moats, uh, I guess, right?

> Don: No, it's not, right? Like its whole, its whole kind of spirit, I guess, the, the soul of the internet when it was first created was to like share things in an open kind of forum where people could all discuss and share information and ideas and data. And, um, you know, corporations, that doesn't make them money, right?

> Don: So it's like how can we, how can we move onto the scene and use this for, you know, our own, our own purpose?

> Adam: Third quote I sent you. Uh, do you wanna share that one? That was like, uh...
> Don: Sure. It says R1 is on GitHub, Llama is on Hugging Face, and what's this 850 billion for?

> Adam: Yeah, that one, like, I think is cryptic, but I, I feel like this gets at exactly what you, um, are getting at.

> Don: Yeah. It-- I, I think that it, it just means that like why, why are you giving me $850 billion when like anybody can like fork this code?

> Adam: Yeah. Okay, and so that's what our discussion or me prompting you, sending you texts late at night, um...

> Don: I mean, it's not like I was busy. It's fine.
> Adam: I think it was like 9:00.

> Don: It was, it was... No, it was like cl- I don't know, close to 10:00. It was like 9:40 or something.

> Adam: What time? Let's check.
> Don: We gotta bring, bring receipts. In your seats.
> Don: Okay, let's see. Adam... Ni- okay, 9:20.

> Adam: 9:20, there we go.
> Don: 9:20. I win this round. Okay. Uh.
> Don: But you ended at 9:50.
> Adam: Okay, yeah, so that's closer.
> Don: Yeah, it was close to that.

> Adam: Yeah. Okay. Anyway, so this made me think like, okay, let's bring Don over. You live super close, but I never see you for some reason.

> Don: 'Cause we're both hermits, and we never leave our house

> Adam: Yeah, I'm not huge on leaving the house. But yeah, thought let's bring Don over. I'm gonna call this format Stack Trace, working name. We'll see how that goes. But it's like, you know, when something blows up and you get a giant stack trace and, you know, you have to kind of figure out what the error is and peel back the layers one by one, right?

> Adam: So I thought if we could peel back through these quotes, uh, from these articles that I thought were super interesting The Brockman one is like, is like brand new, right? Uh, it's now the 29th. I think it was like a couple days ago they released their new framework. So I thought if we can walk backwards from whatever the business case to the engineering, right?

> Adam: Like what they're building, how it works, because like none of this makes sense unless you understand like what pre-training is, what a base model is, like what OpenAI is even doing or, or trying to do with their new models. And like once we add some meat onto these bones, maybe we can figure out, uh, if, if these, you know, if these companies make sense, if they'll be profitable, if the world will change, et cetera.

> Don: Sounds like a good idea.

> Adam: Okay. So let's start with what training is, right? So did you ever use, um, the old school Copilot where it was like autocomplete in VS Code?

> Don: Um, I used something similar, um, in IntelliJ. So like I didn't, I didn't use VS Code too much, but, uh, IntelliJ had like autocomplete and it started getting smarter and smarter, right? Like it would sort of look at like the context in which you were writing and try and propose something. I would say that maybe 60% of the time it was useful, but like 40% it was like way off.

> Don: It was like, I don't want that. And then it would, it would try and-- You get into this state where it's like press a button to autocomplete it. It's like, but I don't want to. So now it's interrupted my flow, right? Because I can't just press a button or else it'll spew out all the stuff I don't want. So I'd have to like hit another button to cancel it out.

> Don: Got in the way a lot. I don't know if this is just a me problem, but it got, it got in the way of me actually writing the code of like, "No, leave me alone. You're suggesting something that's not useful."

> Adam: I feel like people had different reactions to it. Like some people are still using that, that, um, hmm, that kind of format, like that form factor, but, but many people aren't. But that was like the, the, that was like part of the first iteration of these LLMs, right? It was, um, it was just picking the next token, right?

> Adam: So you have like all this code, and then it's like, "Hey, what comes next?" And it, it tries to guess that, right? That's the entire like training objective. It's not, um ... But it wasn't just code, it was for everything, right? So before Copilot even launched in 2017, Google published this paper, "Attention Is All You Need," and it invented the transformer, right?

> Adam: The transformer is the, the T in like GPT, right?
> Don: Okay

> Adam: And it was just, in Google they figured out like, "Hey, let's take this transformer thing, let's feed it all the internet," like every Wikipedia article, every book, et cetera.

> Don: Reread it, yeah.

> Adam: Every Reddit, everywhere. Everything you've ever posted on Reddit is preserved somewhere. And you just get it to predict what the thing is that comes after that, right? So you couldn't really talk to it Right? It could, it could just predict things. Like, you couldn't talk to that IntelliJ autocomplete. It was simpler, right? But out of this came, like, GPT-1 and GPT-2 and GPT-3, and each one had more and more parameters.

> Adam: Like, it was a, a bigger and bigger file. If you think of that, that data model as just, like, a, a file on your machine, right? It just got bigger and bigger. And to, to build them, you know, took more and more compute. And, like, all this compute was being done on GPUs. And so this is, like, yeah, w- whatever, 2017 and several years after that.

> Adam: And OpenAI, at this point, you know, they were kind of a research lab and, um... Yeah, like, OpenAI was a research lab. They were doing a whole bunch of things, right? They, they did, like, this Dota 2 battles where they were trying to beat professional players. They had, like, physical robots that were trying to solve Rubik's Cubes.

> Adam: Like, they did all this stuff. It was, like, supposed to be a, a research-y type organization, and the GPT was, like, one of their bets, right? And it was complicated because, like, to get it to consume all of the internet was this complicated training run, and it was a bit finicky. Um, but it worked, right? Like, it, it started to become good at, at predicting this next token, and, like, as we know, this all, you know, became this huge industry, right?

> Adam: But the, the first thing that they kind of figured out, even maybe, you know, in the very early days, was that, like, "Hey, we have something here where if we throw more compute, if we throw more GPUs at this, like, it just gets better."

> Don: Right, yeah.

> Adam: Like, that is kind of unusual, right? Like, most problems, I don't know, most problems can't just be solved by, like, give it more CPUs.

> Don: I, I, I find the opposite, that, uh, throwing more hardware at it is kind of like a, it's kind of like a trope in, in our, in our line of work, right? Like, if you, if you have some, uh, some code that's not well optimized, it's using a lot of memory, it's taking a long time, you throw more hardware at it and, uh, problem solved until, you know, until it starts slowing down again.

> Adam: That's true, right? Like, why optimize this code? Yeah, that is a trope. Why optimize this code? Just buy a bigger server.

> Don: Just buy a bigger server.
> Adam: Yeah. Just, uh, just upgrade it to the next node size, right? It's like, well

> Adam: So they were in this, they were in this place where they're like, "Hey, we got something that seems like it can think a little bit. We can't chat to it yet. And, like, if we just throw more compute at it, it can think even better," right? So they had this very clear idea, like, "Hey, if we can throw enough computers, then we'll have, like, the AGI or something.

> Adam: We'll have something very intelligent," right? And so let's just keep doing that. So then they just... That was the idea, right? So this is what they called the base model, right? And they called this process Training, simple enough. Get all the text of the world, feed it to this thing, give it as much compute as you can, get something smarter and smarter.

> Adam: Um, so this original hypothesis of just like scaling up this, uh, came from 2014, even before the transformers. There was this guy, Ilya Sutskever, and he had this paper called Sequence to Sequence, and he argued that, yeah, with a big dataset and enough compute, success is guaranteed of like building, you know, some sort of prediction machine.

> Adam: And like he was kind of loose in the details of how that would work, but it was like...

> Don: What, what does success look like? Like define like success.
> Adam: I don't know. Yeah, I haven't read the paper, but it's like prediction, I guess, right? He, he...

> Don: Can make-- like anything, you can make a prediction. The predictions are only useful if they're accurate most of the time.

> Adam: Yeah, so he had come out of, uh, the University of Toronto, this like deep learning group, and they had this great success on what had been this really hard problem at the time, which was identifying images, like picking what the things were in images and tagging them.

> Don: Right. Yeah.
> Adam: And, uh, people had been competing for all different places to do the best labeling of these images.

> Adam: And this group, um, what's the head guy's name? Here he is here. I have a picture of him. Now I don't know his name. Hinton. So this is Hinton, right? He was the professor, right? And, uh, yeah, they, they, they beat this benchmark of identifying images, right? They were just like so much better at it, and they did it with, uh, deep neural networks and just like a lot more compute, right?

> Adam: They like blew it out of the water and, and revolutionized the, the field of machine learning, right? This guy in the background, this is Ilya right here, right? He was one of his students. And, um, I don't know, he looks happy. What do you see? It's...

> Don: Happy. I mean, he's smiling, I guess.
> Adam: What are we looking at? 'Cause people can't see this.

> Don: Oh, we're looking at a photo of, uh, three people in front of a whiteboard and, uh, they're all smiling for a picture

> Adam: Yeah. And so yeah, this is Hinton who became very famous, but, but later Ilya would become more famous, and he's the one who wrote that paper, like just give it more compute and it'll be better, right? And smarter. And so, uh, Ilya grew up in Russia, and then he moved to Israel, and then he ended up in Toronto at 16.

> Adam: Um, and then he studied under Geoffrey Hinton. Geoffrey Hinton brought this field of neural networks back to life. Like everybody had given up on it, and he was like, "No, this is gonna be awesome." And, and they were right, right? Um, they started working on this ImageNet, which was an annual computer vision competition, and their submission was called AlexNet, and they trained on two consumer gaming cards that they had in the basement of U and T, U of T.

> Adam: I don't know, I don't know a lot about GPUs, but you probably do. So they had two, they had two GTX 580s. Is that good or

> Don: 580. I mean, you-- yeah, they were the 80 series back when they had the GTX, um, nomenclature. The 80 series was usually, like, the top, right? So like five is the series, and then 80 would be, um, the, uh, s- the trim level if you were... There'd be 550s is your, like, budget value, your 560s. Um, 570 is like under the 80.

> Don: And then they started coming out with, uh, the 90s, so 590s would be like... And I think they mostly keep to that now. It's like you've got, um, you've got the 59, um... Oh, wait, what am I thinking of? Lost my train of thought. Sorry.

> Adam: Yeah, it was good. Like good, uh...

> Don: Those were good, yeah, those were good cards. Uh, like, I think, like, I'm still rocking a 1080 Ti. It's old.

> Adam: I don't know. They're bad. Yeah, I don't know. I'm not up on the field of GPUs. But the point is, like they, they were able to use neural nets and they just blew this, this benchmark out of the water that had been kind of... People have been inching up, right? Like getting a little bit better at identifying things.

> Adam: And that year when they submitted, like the runner-up got 26.2 of the questions wrong, and they got 15.3. So like everybody had been clo- slowly climbing into the 20s, and they just like cut it in half. They're like, "We got everything except these 15%." Uh, yeah. It's funny, I wrote in that Don should react.

> Adam: Like, so yeah, what do you think? It's just some dudes. It's just three dudes with a GPU at U of T, and all of a sudden they try a new approach and I don't know, what do you think?

> Don: So they got 15% wrong? I mean, you have it written here that I should be skeptical, but 15%'s actually not, like, not bad. What kind of questions are we talking about?

> Adam: That's-- So I don't... If you've ever seen it, it's identifying all these different things, but for some reason there's a lot of dogs in it. So like you have to guess the dog breed and like circle like, "Oh, this is a whatever." And the...

> Don: Like, that's better than I would do. Somebody, "Oh, dog breeds?" Like you would...
> Adam: Yeah, you just get

> Don: I hear, I would just get it wrong. I'd be at like 50%.

> Adam: You... Yeah, 'cause of all those poodle ones, like who knows? Yeah, there's like a million poodle crosses and...

> Don: I will say that the, the Google image recognition still thinks that my cat is your cat. I have like a picture of Pepper from way back in the day, and it's like, "Oh, black cat.

> Don: All black cats are the same, right?"

> Adam: Yeah, I have that too because we had Grizzly before Pepper. So it's like, yeah. It's like, "Oh, here's the thing of, of, uh,

> Don: But I mean, like in Grizz's case, it really has no excuse 'cause Grizz does not look the same. He's like missing his ear and...

> Adam: Yeah, no, you...
> Don: I know. It's like, "Oh, this cat's the same as the other cat with two ears."

> Adam: that was that week where your cat was missing an
> Don: Yeah, I was like, "Oh, you know, it grew back, I guess."

> Adam: Yeah. So every researcher, um, in this room grew up to become, uh, very important, 'cause this was like a revolution when they built this, when they beat this using a new approach, right? So three years later, based on this, Ilya, this guy, he, he co-founds OpenAI, and he co-founds it with, with Sam Altman and Brockman was the original quote, and I'm sure you've heard of, of Sam Altman.

> Adam: Then there was this other party, Elon Musk, uh,
> Don: Who's that guy? I don't... Elon Musk?
> Don: I haven't heard.

> Adam: Yeah. Oh, interesting.
> Don: familiar.

> Adam: Anyways, so Ilya's like, he's, he's the, the research brains, right? He's the researcher who does all the research, right? Brockman is like the engineer, you know, like let's actually productize all this, right? And I, I don't know about the others, like you don't even know who some of them are,

> Don: No. Totally clueless.

> Adam: So he becomes chief scientist, and then in 2020, um, there's a paper published. This is all going somewhere, I swear. I feel like this is really long. But like, I think all this stuff explains a lot if you just understand the, the steps that are taken, right? So then in 2020, they, they actually write a formal, uh, paper that's more than just vibes that says like, "Here is how, given more compute, like we can learn more things," right?

> Adam: Like, "Here's the formula."

> Don: I mean, I assume that they're making some kind of improvements to like how it's like functioning and not just taking like, um, you know, some, some base model code and just throwing more and more compute at it and seeing what it can do.

> Adam: Yeah, we shall find out,

> Don: Right? Because like, uh, it initially was cons- conceptualized as just a, an engine to make a suggestion based on some data, um, and the suggestion would be what you think it should respond to.

> Don: Like w- was, were any improvements made to that rationale or reasoning? Its, its brain, I guess, right? Like...

> Adam: Yeah.

> Don: Or were they just like, "Well, if we just make it faster, it can do all sorts of crazy stuff"?

> Adam: I don't think it's a question of faster, right? It's a question of, um, these, this transformer architecture. First of all, I'm way out of my depth, but I think it's interesting. Like the transformer architecture is very like computationally expensive. You're like taking words and mapping out the relationship between like if you take a sentence, like how close each word in the sentence is to all the others.

> Adam: And so for a single sentence, there's like, if you imagine a graph, there's like a whole bunch of nodes, right? And so when it sees a, a similar sentence, it can kind of predict what's next. So it's, it just takes a lot of compute to do that, and if you feed it more and more sentences, right, it just starts to learn the, the relationship.

> Adam: Like, oh, where does this, um, you know, where does the verb generally go, or what usually follows this? But like it's a form of neural net. Um, it's just, uh, in, in broad sweeps, right? It's not algorithmic improvements. It's just feeding more and more to this thing that looks like a, a neuron, this transformer.

> Adam: Anyways, let's, let's keep going. So, um, so they plot this out on a curve, right? They say like, "Hey, if we spend like X number of dollars on something, uh, we'll get something that's this much better," right? If we're, if we're predicting what's gonna happen next in a Wikipedia co- article, and we spent $500,000, well, if we spend $5 million we'll be that much better.

> Adam: And this is their paper. They say like, "Here's how we do this." Which is interesting because like before this, all these people were competing for ImageNet and it was like you try a bunch of things, right? You have your pile of GPUs in your basement or in your research lab, and it's like try some stuff, see if you can do better.

> Adam: But here they're like, "Dude, we have a graph." It's like...
> Don: Yeah.

> Adam: But you know what I mean? Like, I mean, I, I don't know. What do you think of that? They're like, "We have a graph. We need more GPUs." I-

> Don: I mean, obviously the graph was, was based on, on some like concrete data, 'cause I mean, like anybody can make a graph and be like, "Oh, you know, I, I improved the performance by 20% when I like increased the hardware by this much, so therefore my graph goes to the moon."

> Adam: Yeah. Or like, uh, you got married 10 years ago, so if I graph it forward, by the time I'm 60 I will be married five times.

> Don: And like you n- you need like, you need like a solid base of some comprehensive data points at the beginning of the graph to make a prediction.

> Adam: Yeah. Yeah, so I think it makes sense to be skeptical, but from their perspective, there was something great they could do with their graph, right? Which is say like, "Hey, if you give us more money, we can buy more GPUs, and like per our graph, we'll have a smarter thing."

> Don: Yeah.
> Adam: And so it becomes like a fundraising thing.

> Don: Well, I mean like, yeah, what, w- why else would you make a graph unless you wanted to like, you know, convince somebody to give you money?

> Adam: Yeah, like I have this thing here on the graph, but think what I could do instead of those two, uh, like Dawn GPUs if I had like all the highest end ones that I could fit in this room. Like oh, now we're talking, right? So this is sort of what they do, right? The kind of this graph and this published paper, uh, you know, and it's published in a reputable place, so people have vetted it.

> Adam: Kind of means they can go to investors and say like, "Hey man, write us a check and we're gonna build something." And so they work on this, right? So, so for four years at OpenAI, they just keep making bigger models, right? So they make this GPT-1, which as we discussed is like predicting based on a bunch of internet text. Excuse me. And then they make, uh, GPT-2 and then they make GPT-3 and it, it seems to work, right? Just more compute and things get better.

> Adam: And if you go back to what we were talking about about the price of OpenAI, like a lot of the initial price and the, the current excitement is just about this idea, right?

> Adam: Where they're like, "Hey, give us more money and we'll have a smarter thing. Hey, let, let's do this, right? And they've continued, like they've gone from a small company of, of five people

> Don: I'm assuming they had some kind of write-up as to like, "It'll be... We'll have a smarter thing, and this is how we will make money on it."

> Adam: I don't know. I don't know that they did.

> Don: I mean, uh, like, unless they're going for, like, research grants. But if you're going to, like, you know, venture capitalists or something, right? Like, they're gonna be, "Yeah, we'll give you a bunch of money, but we want a return."

> Adam: Yeah, so originally it was financed by this guy who you said you didn't know, uh, Elon Musk, and, um, I don't know. He was just like, "Cool. Let's, let's build the, the-- let's build the, the super AGI of the future," right? There was a little bit, uh, in the early days of all the people involved in this where they all believed in this idea that we could build a super human intelligent machine, right?

> Adam: And, uh, I don't think that's the topic for this podcast, but like that belief meant when somebody got a published graph saying like, "Listen, IQ goes up, money, GPUs go up, smarts go up," and they're like, "Let's do this," right?

> Don: Seems to
> Adam: Yeah. Okay. be what happened.

> Adam: Yeah. Right? And so, um, yeah, that's... I mean, in the simplest terms, that's where their price comes from, right?

> Adam: That's where if they're, if they're saying that they're currently valued at like $850 billion, which is an astounding amount of money, like, I don't know, like Apple is, you know, a trillion or something. And it's, it, it's an astounding amount of money.

> Don: Apple makes a lot of things
> Adam: Apple-- That's not my point. Like Apple makes a lot of things.

> Adam: These guys just have this trick, right? I mean, it's, it's amazing trick, but, uh...

> Don: I don't think that out of that 850 billion, like most of it is just people would be like, "Here, I'll give you some money and just do whatever. I don't care."

> Adam: No, no. People expect return. Sure. Yeah. But they, there's like a premise in the middle, right? Which is like, if we can build this smart thing, you know, we can replace humans, we can replace labor. Like they are extrapolating.

> Don: I gue- I guess where I'm getting hung up is what was, what was the thing that they were buying for $850 billion?

> Adam: Right now.

> Don: Like just smartness? Like, "Yeah, I'll buy, you know, here, like 500 units of smart. We can have 1,000 units of smart." It's like, "Cool. Here's $850 billion."

> Adam: sort, sort of. We'll get into this more as we go. Like, I mean, at this point it wasn't that expensive, right? It was like whatever. Like...

> Don: No, I know. But now it's like
> Adam: But no, yeah. Exactly. Yeah, yeah. Are they just still buying units of smart?
> Adam: Sort of, right?

> Don: not a good business plan.

> Adam: Yeah. And so, um- You know, OpenAI is secretive, but also lots of people work there and people have left and, and come. And, um, you know, when they were taking off, right? Especially when, when ChatGPT took off and it, and it became a big thing, were worried internally because, like, the, the thing that they, that they said that was leaked was like they, they would whisper like, "We can write down our entire business strategy on a grain of rice." I was like, the...

> Adam: So they were worried because they're like, if somebody knows what the strategy is, like, how do we compete? And I thought that was-- But like, what do you think that was, the, the business strategy that they would write?

> Don: Well, that's what I'm confused about. That's why I'm asking questions. I'm like, what are they buying? Like what...

> Adam: But guess, what do you think their business strategy was that they could write down? So they had a very specific business strategy that they thought could write down on a single grain of rice.

> Don: Ma- I don't know, make charts to get, to get funding? It seems like it was just like, well, if we can keep, get more investors and get them excited, we can make more money, and that seems to be the business strategy, 'cause I have yet to hear of how this translates into something that could make all those people money back.

> Adam: Yeah. So I mean, in its simplest terms, right? They, they just set up an API hooked up to their thing that they trained, right? This is, and then you pay money to use it.

> Don: Yeah. Yeah, so like what Microsoft tried to do with Copilot, and they had like about 400 million people using Microsoft 365, but they got an attachment rate of like 4%, 'cause it turns out that people don't wanna actually pay money for that.

> Adam: But people do pay money, like for ChatGPT, right? This is
> Don: Sure. Much money is that compared to the f-, $850 billion in funding, right?

> Adam: question,

> Don: They have like, I'm pretty sure if you looked at OpenAI's books, it's in the red like every quarter.

> Adam: right?
> Don: They haven't made any money.

> Adam: Well, they, so they make money, but the question is if, if they're profitable. I think they're different things.

> Don: Yeah.
> Adam: Yeah. They haven't made any profit.
> Adam: Yeah. Okay. I'm gonna bring it back.
> Don: You can cut that out. That's fine.

> Adam: Uh, I'm, I'm cutting this all. None of this, none of this will end up in the final version. No, I...

> Don: Cool.
> Adam: No. So yeah, so they built an API, right? So early, like GPT-3, I used it.

> Adam: Um, so this is before the chat. It was just token completion. Like I, I tried to use it before, like you would have to... I tried to use it to write tweets for my work, 'cause like I would write a blog post, I didn't wanna write the tweets. But you would have to be like, give it an article and then a sample tweet, and an article and a sample tweet, and then when you give it your article, then it's like, "Oh, I get the pattern

> Don: Complete it for you.
> Adam: Yeah.

> Adam: You couldn't say like, "Hey man, write me a tweet." Like it didn't understand that. You couldn't communicate with it. Anyway, so they put this on an API. They charge for it. People like it. It's exciting. Uh, but it's small, but they're small, right? But they're like, "We're onto something. Let's raise more money." And yeah, their business strategy that they were worried about, that they said you could write down on a single grain of rice was, was scale, right?

> Adam: Like the word scale, because they're like, "We have this thing on this API and people are paying for it and it's, you know, it's, it's one unit smart. If we had 10 times the amount of GPUs,

> Don: And we can...

> Adam: we can have 10, 10 units smart," or whatever the graph was. So they were like, "We gotta go, man. Like we have this thing, it's gonna change the world. But like anybody can look at what we're doing and be like, 'Oh, we could do the same thing.'" Right? There's no, um, secret sauce from their perspective. They're like, "Dude, if people knew all we're doing is trying to get as big as possible as fast, like we'll be in trouble."

> Don: Yeah, so like the under- the underlying, um, algorithms are, are easy to replicate.

> Adam: Like, I mean, it was published research, 'cause they were a research place and the original research came out...

> Don: All in the public domain.

> Adam: Yeah, it came out of, uh, Google and then, you know, Hinton worked at U of T. Like this is all like published research.

> Don: Yeah, it's all about those nasty institutions that do like research for the good of humanity.
> Adam: But

> Don: It's not walled up, right? Like it's, it's open. It's out there for people to just grab.
> Adam: these people were the researchers, right?

> Don: Gotta lock that down.
> Adam: But they, these people were the researchers. It's not like they were...
> Don: I know they were the researchers, right? And like all their stuff is open for the public. Yeah.

> Adam: That's bad, is what you're saying.
> Don: Well, it-- from somebody's perspective, that's super bad. Yeah, yeah. Yeah.

> Don: Seems to be that's what they're complaining about now, right? They're like, "Oh, well, like anybody could do this." Well, now they're worried

> Adam: So then they were worried, 'cause this was all public that they published and it was like, yeah, anybody could look at our papers and see like, "Oh, let's scale this up." And this, you know, this is the super intelligence.

> Don: A good thing though. Like anybody can look at their paper and they could make improvements on it. Like, isn't that good?

> Adam: I mean, uh, yes. So you're saying it's good for humanity 'cause we'll get this great tool. I totally agree with

> Don: Yeah, I think, yeah, like w- what's-- it's all a matter of perspective, right? Like that's great. Like that's what it's meant... That's what, uh, those institutions, that's why they make them public or open. That's why journals are like open, like you can go request anything from them and stuff, right?

> Adam: But it's not great for the idea that they're like, "Hey man, give us more GPUs and we'll have this super cool thing."

> Don: Yeah, you'd have to get a research grant, right? Like you'd have to get money for, that's not going to be paid back because it's just to actually do the work, right? It's to accomplish this improvement in, in technology or this revolution in technology.

> Adam: 'Cause- Or more relevant is like, uh, you know, they exist as... I mean, they were a non-for-profit at this point

> Don: Yeah.

> Adam: Kind of fell by the wayside at some point. But like this idea that, okay, I'm gonna ask you for these GPUs so I can make this smarter service, and then you'll get your money back. But if you say, well, like, hey, but if this is all published research, like could somebody else just, um, use your research and get another Don to give them a check and then...

> Don: Well, yeah. Yeah, of course, right.

> Adam: So then like this is why they were scared, right? So it's like a race. The way that we can beat our competition is we just go faster, right? Like we move faster, they're not gonna be able to keep up. Okay. So let's, uh, let's see. Yeah, so that, that's the thing, right? Is like now they're like, we need to move quickly because we have this trick and it's profitable. People look into it, they can repeat it. Um.

> Don: And, and that's bad because they want to inevitably be the people that hold the keys.

> Adam: Yeah. And I mean, uh, from the people who believed in this AGI idea, right? They had like, they had this idea that the first super intelligence that came around would be all-powerful, and so it better be us 'cause we're great upstanding people who, who control it and not China or Iran or something. Or, or just that guy down the road, right?

> Adam: It's like they had this idea that whoever gets there first, this will be so powerful, we should make sure it's us 'cause we're a safe alternative.

> Don: Like the same rationale as the, the atom bomb.

> Adam: Yeah, right. But from a corporate side, 'cause at this point, um, I don't think national security's gotten into it yet. At this point it's just a bunch of nerds building this thing, right? It's not... Uh, but the US will get involved. Okay, let's keep going. So in the year, um, 2022, DeepMind, which was a group within Google, right?

> Adam: They published this paper called Chinchilla. So at this point, like the GPT thing, you know, it came out of Google. Google wrote a paper, but they didn't really build anything on it except an internal LLM, and then OpenAI ran with it. Google sees it's something important and they're, they keep working on it, and so they put out this Chinchilla thing.

> Adam: And, um, it shows that their graph is kind of wrong,
> Don: Oh. That's not going.

> Adam: ends up with, but the amount of data that you trained it on. Which makes a lot of sense. It's like you need to give it more information for it to get smarter.

> Don: Yeah, it needs to know more, um, so that it can have, like, a bigger library to draw from.

> Adam: Yeah. And so you can build it bigger with less information going in, and it's just, it's not smarter, it's just bigger, right? So

> Don: Key factor is the data.

> Adam: data, right? And at the same time, so DeepMind... I mean, Google's obviously a huge company. DeepMind, um, releases this paper saying, "We, we did this, like, 400 different ways," or whatever the number is, and like, "Here's this clear graph.

> Adam: You need to give it more data as you scale up the size and compute." At the same time, or a couple days earlier, Google released this thing called PaLM, which was a model it trained, like a, you know, a, a GPT-type algorithm, um, that they had spent $100 million of compute training. 'Cause these things are expensive, and they're like, "We're gonna build the biggest one."

> Adam: But the Chinchilla paper showed that, like, they actually did it wrong, right? They were just giving it all... Like, it, it didn't have sufficient data. Yeah,

> Don: more compute, but it didn't have a, a bit larger data set, so it wasn't-- it didn't achieve the units of smart that they were expecting.

> Adam: exactly, right? That's my understanding of it. And, like, it's the same company. Like, they put it out and they're like, "Yeah, this is great." And the other group's like, "We have a graph and we've determined that you know that this is not great."

> Don: Graph is wrong.
> Adam: Well, not the, the thing that you spent $100 million on is wrong, right?

> Adam: Like, you built this fancy model, but here's, it's not on our graph. It's not on the Chinchilla line. Yeah. I mean, it's such a great name, right? So anyways, Chinchilla doesn't break the religion, right? Where the religion is, like, I'm calling it religion dismissively, but, like, the religion is, like, if we can give more stuff and...

> Adam: Yeah, the doctrine. If we can give more resources to this thing, it'll be better, right? So Chinchilla doesn't really break it, it just, it adds a new important wrinkle, right? It's like...

> Don: It, it, um, sounds like it reveals an important factor making it work.
> Adam: Yeah, you need the data.

> Don: It's not just compute.

> Adam: And so at the same time, the same month as Chinchilla, OpenAI publishes a paper that they call InstructGPT. Um, so this is... And I don't know. Guess, guess what InstructGPT is

> Don: Guess what, uh, you are instructing it to do something, so you're giving it, uh, data to learn on?

> Adam: How would you instruct it?

> Don: Um, you would have to feed it similar data for what you wanna accomplish. If you wanted it to learn to write a book, you would have to feed it a bunch of books.

> Adam: So like you're, I mean, you're sort of close. But no, this is, um, this is ChatGPT, so...
> Don: It's a different way of asking it to do something.

> Adam: Yeah, because before, right, you would give it a bunch of text and it would predict the next token.

> Don: So now you're just talking to it.
> Adam: Now you're talking to it. Instructions, so they call it InstructGPT.

> Don: Okay.

> Adam: So they do this, um, let's see. Gonna read from this. Yeah, do you remember when ChatGPT came out? Or you weren't as keen. I was always keen on this stuff.

> Don: No, I wasn't, I wasn't a early adopter. I was, um, kind of just seeing how it was gonna pan out. Um, I saw, like, a lot of, uh, usefulness for it, but it wasn't, um, it wasn't accurate enough to, to implement in my every day. So, um, you know, it didn't really affect what I was working on at the time. But I, I was aware of it, you know.

> Don: I read articles, I kept up on it.

> Adam: Yeah, I remember 'cause I had used GPT-3 to do the tweet thing I was talking about, and they came up with this chat thing where, you know, the difference would be like now you can just say like, "Hey, write me a tweet about this thing." And it would. I mean, of varying quality. But I was like, "What's the big deal?"

> Adam: Like before I could just give it all these examples and the, and the autocomplete, and I didn't really get it at first. But then I was like, "Oh yeah, this is so much easier to say like, 'Write me a tweet,' than to be like prepare a big thing where it would autocomplete."

> Don: There's less overhead to getting it to do something because, and just kind of interfacing with it as, like, a person.

> Adam: Yeah, and so before, right, they were doing all this training, and they called this the training step. But now with InstructGPT that they published this paper of, they add a, a new step that they called, uh, post-training.

> Don: It's kinda like bringing the im- your interface with the, the, um, AI. The interface is changing to be more, um, natural for humans. So it broadens up its, uh, applicability or its, um, appeal to, like, a broader group of people. 'Cause, like, up until then, like, who's gonna feed it a whole bunch of data like you were doing with your tweets?

> Don: Probably somebody who's already kind of technically inclined or involved in that. But, like, not your, you know, regular Joe that's, you know, just n- not computer savvy. But if you make it so that your interface with the API is more like just like you were talking to somebody, anybody can talk to someone.

> Adam: Then it starts feeling like a real thing that can think, right? And it's funny 'cause, uh, Ilya, this original guy from, from the photo there, he's gonna come up on this a lot, right? Like, when people were talking about how smart these things were before they had the chat interface, I'm pretty sure, you know, it didn't seem smart to people.

> Adam: But he said like, "Okay, well, if I give it a whole like Agatha Christie, you know, murder novel, and I take out, you know, the last chapter where the killer is revealed, and I just put like, 'And the killer is...' And then I feed that to it, and it says who the killer is and it gets it right." He's like, "Clearly it's thinking," right?

> Adam: Like it's able to consume the whole novel, understand the clues, and come up with the, with the answer is.

> Don: Or all
> Adam: Hmm. and then they move on to a third or a fourth, right?

> Don: But it's always then, then they go back to the sec- "It was this guy." And, like, that's, like, a pattern or a formula, and, like, if you've watched enough of those shows, you'll, in the first couple minutes, be like, "He did it." And you're gonna be mostly right.

> Adam: Yeah, yeah.
> Don: But I-- Did you have to think?

> Adam: Well, so one thing I should say I don't care about is like whether we wanna call these things like thinking machines or whether they have a,

> Don: Fair enough.

> Adam: whether they have like an internal experience. Like I don't really care. But I feel like I agree with Ilya. If you give it that and it comes up with the answer, I mean, maybe it's not conscious, but there's some sort of reasoning happening there, even if it's like, "Well, I picked the second character," and whatever.

> Adam: Anyways, back to the main thing. So, so they come up with this instruct, right? And the, the process is this post-training, which is basically they just use humans, right, to, to score things. Uh, let me... I wrote this down. I should actually read what it says. So you, you train a reward model for the preferences, right?

> Adam: So you get the model that does this autocomplete really well, and they call it reinforcement learning from human feedback. So they have to use people to basically give it a response, like give it a, a chat sample and then, uh, like the idea is you could ask Don a whole bunch of questions. Like you pretend to be ChatGPT and give the answer.

> Adam: If we get enough of these and then we train our model on those, right? So it's eaten the whole internet and it's this giant model, but then we're gonna give it just a whole bunch of ch- like human-derived ChatGPT responses. It's gonna learn like, "Oh, this is what I do,"

> Don: Yeah. I mean, it's also paying attention to what you say to it too, right? And like adding that into its model. Like all the questions you ask probably are also getting added to some kind of library, so it's learning as you're talking to it.

> Adam: Not at this stage, right? At this stage, it's like they have this autocomplete machine And then they don't yet have the chat model, but somebody's like, "Well, if we put together a whole bunch of human examples of chat and response, and we feed it to it, now it knows when I give it an answer to respond." They call it instruction following.

> Adam: So we're like training it, right? Just like a dog. We're saying like, "Hey, good boy," when you give this response, and, "No, bad," when you do this.

> Don: Right.

> Adam: And so th- anyways, this is the birth of, of ChatGPT, right? So instead of just predicting the next token with the instruct part on the front, the RLHF, it's learning, um, it's being trained to respond to instructions, right? Okay. Fuck, I feel like there's a lot to cover here.

> Don: Speed run it.

> Adam: Yeah, yeah. So the, the thing that happens, right, is that becomes the post-training step, right? So there was training, and now we have this post-training step where we make it more human. But then they decide to rename that, um, first training step where it consumes the whole internet pre-training, which means you end up with this weird world where they have a pre-training step and then a post-training step.

> Adam: There's no actual training step. Like they've accidentally...
> Don: They've removed, they've removed the training

> Adam: Yeah, exactly. The training is gone, even though it still exists. Um, let's see. Two steps, do the giant run. Okay, so then mid-2023, start a new training run. Same idea, right? Let's just, let's do an even bigger pre-train, right? So we've trained on the whole of the internet or a lot of it, like let's add even more, right? As we know, I guess they, they trained it on a lot of books that they probably didn't properly have access to, but it's like, let's feed it more data.

> Adam: If we understand the formula, let's make it even bigger. We'll have an even smarter model. So that's in mid-2023. They call this Orion, and this was supposed to be ChatGPT-5. So 3.5 was the first ChatGPT, and then there was 4, and they came really close, and they're like, "Let's make 5." Because the difference between 3.5 to 4 was really big.

> Adam: They're like, "Let's make the... You know, we're gonna stair-step up.
> Don: So this

> Adam: You know, we'll get data from, from next gen," right? Like we'll just more and more data. Um, so it takes months of training and reportedly $500 million. So at this point, they have their graph. They're getting their funding, right? They're like, "We're spending $500 million just to train this base model, Orion.

> Adam: It's giant." Um, guess what happens?

> Don: yeah, I'm not, not familiar with what happens. It, uh, it doesn't perform as well or it performs way better than they expected?

> Adam: I mean,
> Don: to, uh... those, those... Yeah

> Don: Uh, I, I'm going to... Is this around the same time where they, um, kinda got caught scraping a bunch of proprietary information and they're like, "If you make it illegal to steal things, we won't have a business"?

> Adam: Proba-- I mean, probably, right? Because these things are hungry for data,

> Don: Yeah, were trying to get it from wherever they could and, uh, you know, they, they stole a bunch of stuff and they're like, "Wait, if stealing is illegal, then w- we won't be able to make any money."

> Adam: I feel like that characteration, char- that characterization would not be endorsed by OpenAI's, uh...

> Don: I mean, read his quote. Pretty close to what he was saying. He was saying, "Well, like, if you make it so that we're not allowed to steal copyright works, then our business will go under."

> Adam: Yeah, I mean...

> Don: So, and stealing is, is illegal, so the, you can extrapolate from that and you could put it in...

> Adam: mean, steal is,
> Don: It says... steal is the wrong word though, right?
> Don: Well, well, okay. Um-

> Adam: It's like reading, right? Like, if a AI reads your website, I mean, you've given it permission to do so. I mean...

> Don: I, if, yeah, so if I read a book and then I write the, on, on the same book with those same characters in it and call it the same thing and then release it,

> Adam: That, that's copyright infringement, right? But the thing is that the, the models, I mean, that's, that's the crux of the, like, legal case,

> Don: Yeah, no.

> Adam: right? Like, "Hey, did we just learn from the book the same way that I might learn from reading the book? Or, you know, have we copied it?" And anyways. I think there's arguments on both sides.

> Don: Yeah, I think in this case, especially for why they settled, was that there was examples of it like reproducing some of the works verbatim.

> Adam: And then that's copyright infringement, yeah. Yes. Okay. So, it does not perform well. So they spent,
> Don: Yeah, I didn't...

> Adam: they spent like 500...
> Don: What was wrong?

> Adam: Well, maybe, right?
> Don: 'Cause of the chart said that if they had data and compute, then units of smart

> Adam: Would go up, right?
> Don: go up to N level, right? Where N is equal to the compute and data.

> Adam: Yeah. And so they, they, uh... Wait, let me make sure I get this right.
> Don: So there's a factor that they didn't account for.

> Adam: So yeah, reportedly it's $500 million that they spent on that first run, and it was, it was like the model was fine, right?

> Don: Right. Oh,

> Adam: right? We gotta try again. We gotta get the smarter one. I don't know if the first one or the second one was called Orion, but by that time you're up to a billion dollars in compute.

> Adam: And that second one, like they did ship. And I, I remember when they shipped it because Sam Altman said something like, "Hey, we have this new model. It's pretty cool. Not sure if we'll release it for a long time, but like he kind of downplayed it. He's like, "It's all right." You know what I mean? He wasn't like, "This is the most exciting thing."

> Adam: And so this was, um, it was supposed to be GPT-5, blow everybody's socks off. We're at the next level of smarts. But they released it as 4.5, and it was super expensive if you used the API, right? Um, and then I used it a little bit, and it felt kind of like more natural. Like, I used it to get critiques on my writing at the time.

> Adam: Like, "Hey, what's wrong with this essay?" And it felt like more... It's hard to describe. It, it felt like more human or something.

> Don: Okay.

> Adam: So I thought it was great, but, but they took it away, right? It's, it's gone. You can't use it anymore.

> Don: What was, uh... Why did they take it away?

> Adam: So interesting theories, right? But like one for sure is, you know, it was 10 times the size of GPT-4 point whatever, right?

> Adam: A lot more expensive. Like requires 10 times more servers. Like it's just-- And it, and it's like it's a bit better. Like

> Don: results didn't scale with-

> Adam: some people were like, "Yeah, no, it's... I mean, I can tell it's a bit better." But like you're like, "Yeah, but it costs 10 times more."

> Don: That sentence more when, you know, the, uh, the results are, you know, maybe not as obvious as you'd hope.

> Adam: so they pulled it. At some point they, they took it away. So they announced it, they brought it out, but then they took it away.

> Don: I remember that. It just, like releasing it and then, uh, it getting, it getting pulled like almost immediately. I

> Adam: Yeah, 'cause imagine that, like you work on this giant project and like it, it takes forever. It uses so much compute. Like I imagine the engineering just to scale up to use that many servers and do-

> Don: think there were some criticisms that said it was worse in certain cases.
> Adam: It could be, right?

> Don: Yeah. Like I, I think I remember them, like they came out with it, and they were so pumped, and then everybody started using it, and they're like, "Actually, we prefer the other version."

> Adam: Oh yeah, that was-- People really liked 4.0 'cause 4.0 was like, it like, it was very encouraging. It was like, "Hey buddy, I'm your best friend." Like, uh, sycophantic they called it. And when, when they rolled out versions after that, people were like, "I don't know, I kinda liked that one that was always telling me how smart I

> Don: That was paying me compliments.
> Adam: am." Okay, so have you ever had a project this big fail?
> Don: No. No, I speak from experience. I've never had $500 million project and, uh, it like flopped.

> Adam: 'Cause that's a huge failure. But there's also this problem, right? With like as I said, like their, their business case is predicated on this, like so... Like the, the business case is predicated on that they're gonna make this forward progress, right? So it could be devastating. So that's probably why they did a second time.

> Adam: They're like, "We're not giving up on this." Um, in the middle of this, um, Ilya, the guy we're talking about, he, he left. So he just, he left OpenAI. Uh, not a good sign. Um,

> Don: There has to be some kind of mitigating factor to why... Up until this point, they've been operating on the premise that if they just give more compute and data, that it will increase according to this chart.

> Adam: Why it didn't work.

> Don: Then they, they increase it by 10 times, and like people are like, "Meh, we're, we, we don't actually don't like it."

> Adam: Yeah, yeah. It's gonna type... So the answer is, this is why I'm taking it, it's that quote the, from Brockman, so it's all gonna connect back. So, um, yeah, I think like, uh, like a lot of people have this perception that these labs, like OpenAI, like they're, they're huge, they're making all this money, they're sitting on these big piles of cash.

> Adam: People are paying them for this product. Like it's an amazing place to work. Like they're, they're gonna take all our money. Uh, I don't know, that it's this great place to be. But if you think of it, it's really high stress, right? Like they need to keep this promise going. It's very important for their valuation that they're always able to have the next exciting model.

> Adam: Like the whole thing is premised upon, you know, number go up, right?
> Don: That's, that's most corporations and

> Adam: But just being the hottest one with this huge v- like valuation, and it's not like Apple where they have phones and stuff like installed. It's like they have this API that you call, and if it's not getting better, and if there's alternatives, like it's just, it can very quickly...

> Don: And I guess the, the thing is that when people didn't like it and you say, "Well, why?" Right? It's like, well, didn't... It just didn't feel as good. It's like, are the results based on feelings? Do they, how do they quantify I guess?

> Adam: Yeah. Um, it's a whole 'nother topic. We should
> Don: Okay. I mean, I imagine there is, right? There's like

> Adam: Yeah, they...
> Don: that they measure and they're like, "Ah, you know, this is..."

> Adam: The benchmarks, right? In the, uh, like in the early days, they tested against like the LSATs, like lawyer tests, like the GRE, like graduate tests. Again, like...

> Don: And then when they had the $500 million model and the 10 times more expensive, did they perform those benchmarks and it was like way better? Was it like 10 times better?

> Adam: No. No, it was like a little bit better, right? It was...
> Don: Okay. Like that's what they're basing the result

> Adam: Oh, yeah. It's, it's a bit, yeah. We got, you got an 82, it got 84, and you're like, "Oh, but it's 10 times better." And you're like, "Well, there's only s-" Yeah.

> Don: And maybe it's one of those phenomenon where like, yeah, but that last 10%, like being perfect, it's very hard. It's way... It's like a logarith- a logarithmic scale, right? Where like you could put in 10 times, but you're not gonna get 10 times improvement on that score, right? You're gonna have to put like 100 times in to get like, you know, percent. It's the final 10% is the hardest. Is it like one of those?

> Adam: Well, also there's like, um, some of these benchmarks. So there's this benchmark called, um- SWE bench, where SWE is software engineer. It's-- People made it and it's, it's like 500 real world open source tasks from the Django project. Like these were tickets on Django like, "Oh, this is broken," right?

> Don: Yeah.
> Adam: And, um, somebody fixed it and whatever, and so they built this benchmark.

> Adam: It was like, can you fix this specific issue, right? And if you can, you get a point out of 500. And these, um... So the, this is way after this. They were training on all of these, and like the numbers keep going up and they get to whatever, like 85 or something. And nobody gets past 85. Occasionally somebody gets higher.

> Adam: But then when they look into it, like some of the, the questions, like the evaluation is just wrong.

> Don: Okay.
> Adam: But like 85 was the max. You can't get it-

> Adam: when somebody gets 93, like they've actually just memorized and are giving the correct wrong answer, right? It's like, yeah. So things get very s-sloppy. But anyways, I gotta continue this.

> Adam: So, um, so this goes on for two years, right? So they build this giant model. It's, it's not great. Um, and uh, SemiAnalysis, like an industry research place says like, "OpenAI's leading researchers have not yet completed the successful full scale pre-run, um, that has been broadly deployed since May 2024." That was GPT-4o.

> Adam: So like that's not good, right? It's like the, the main thing they do, they haven't been able to do a new one and, and time is, is passing on, right? Internally, you have to imagine they're, they're trying all these things and, but they're not like moving things like, like they see. Um, wait, let's see. And even inside, people didn't really agree on why this wasn't working, right? Like, uh, as you said, like what, what's the reason why they got bigger and didn't get better?

> Don: Right. Yeah. So they, they looked into it and they couldn't figure it out?
> Adam: Well, I mean, what's your guess?

> Don: What's my guess? I, I-- Well, I don't know. You want me to just guess? Um, let's see, what would the guess be? Something to do with, uh, the core way in which it operates. It's just m- m-- They, it got to the point where more hardware isn't gonna actually make up for improvements in the algorithm.

> Adam: the thing, um, the thing that was suggested by Ilya, who left, is, um, they, they ran out of internet.

> Don: Oh, you mean like there's n- it needs more data?

> Adam: Yeah, so like they made these early versions. They scrape a lot of the internet, they scrape all these books. They, they feed it to it and it's great, right? And then you're like, "Okay, we need 10 times more." So like, okay, we used to download the source code on a GitHub repo. Now let's get every revision, right?

> Adam: Let's get all the history. Well, the, it's just like less good data, right? Or like we got every Reddit You know, important posts, let's go to the really obscure forums or let's... It's like there's just less good data out there.

> Don: Well, it seems that they've reached the limit to what the core algorithm can actually solve given its data, right? You

> Adam: But no-
> Don: don't need the whole internet to, like, we operate every day without the whole internet to like,

> Adam: Yeah.
> Don: like figure out answers to questions, right? So if you need the whole entirety of the human internet

> Adam: Yeah.

> Don: to be a little bit better, then maybe you're not using the data you have as efficiently as you should be

> Adam: For sure. I mean, I agree with that. But for this model, they've, they have this graph that says like if they can get more good data, it will climb. It doesn't, it doesn't make as much progress off at F as we do, but they've hit this limit where like actually the data left is just not that good, right? It's like just...

> Don: You've eaten all the good parts, and just there-- only the crumbs are left, and they're not gonna get you where you wanna be.

> Adam: Yeah, and I'm trying to find this. So, um, in December 2024, like Ilya who left, um, he-- So he left OpenAI. There was a whole kerfuffle with, he tried to get Sam Altman kicked out and, uh, he failed at that.

> Don: Corporate drama.

> Adam: Yeah, corporate drama, right? The, the researcher guy tried to like make a power move and the executive people...

> Don: Make a movie about that someday.

> Adam: Yeah, right? Anyway, so he starts a new company and then he's at NeurIPS. He's at this big conference where he's being presented an award for his great earlier work that, that led to all this and he, and he gives a talk, right? Um, let me find this. So here's, here's what he said. Uh, you can read it.

> Don: Pre-training as we know it will unquestionably end. Why will it end? Because while compute is growing, better hardware, larger clusters, the data is not growing. But we have but one internet. You could even go as far as to say that data is the fossil fuel of AI.

> Don: Um, I think he's alluding to something I was saying earlier where,
> Adam: Hmm.

> Don: Needs, it needs a better, it needs a better s- like it needs to use the source it has more efficiently, right? Like it's whatever-- however it's translating this data into coming up with answers, it needs a lot of data. I guess a way to think of it is it needs like 10 units of data for one unit of smart, right?

> Don: And like that's not an efficient ratio. They've now capped out. They have all the data. So they have like, let's say 100 data is all the internet, and they're getting 10 units of smart. But they wanna increase that to like 15 units of smart, but they're already at 100 units of data, and the ratio they have is not enough.

> Don: So you're either gonna try and find more data where there is none, or you're gonna have to find a way where you can use the data to increase your output. So like 100 data equals 20 units of smart. So how do you do that? Well, it's gonna have to, whatever, whatever reasoning the algorithm is using to come up with answers is not efficient enough given the data that it has

> Adam: Yeah. I, I agree, right? And so they call this, uh, the pre-training wall, right? Pre-training was the original training that they renamed the pre-training wall. They're like, "We just can't... There's nothing here." Like it's, "We can't get past this." We've, uh, or as Ilya says it, right, like there was these fossil fuels, which was all of the internet and all these books, and we ate it all.

> Adam: We're out. We've e- we've hit peak oil. There's nothing left.
> Don: There's nothing.

> Adam: good as we can learn, so what do we do, right? So they have to find, um, another way, right? Um, let's see. And so what happened, like there's been lots of AI stuff that's happened from here to then, right? Like just in the past six months, like coding agents have gotten so much better, right?

> Don: Uh-huh.

> Adam: But this wall has not been overcome, basically. Let me find where I am here, 'cause I wanna jump forward. Okay, so to, to understand what happened next, like how these improvements happened, we have to go back to DeepMind, right? So DeepMind was the people who released the Chinchilla paper, but the more important thing was like, I don't know if you remember like a decade ago, there was this AlphaGo.

> Adam: Um, do you remember that? The game Go.
> Don: Yeah, yeah, I remember that.

> Adam: These guys, they had this DeepMind company, got bought by Google, and originally they, they started it playing Atari games. Then eventually they did Go and then chess, and the, the way that they trained it was this reinforcement learning. So they create something, they get it to play Go against itself, and then whichever one wins, they like let that one continue, make two copies of it.

> Don: Right, so like kind of like a evolution type thing.

> Adam: Yeah, so it learns, but uniquely it doesn't need the internet. It's not reading Go books, right? It's playing Go.

> Don: Creating its own data.

> Adam: It's creating its own data by playing the game against itself. And when they originally created this, like Go was considered like uncrackable, and then they had this big, Google had this big tournament against the best Go player in Korea or, or something.

> Adam: Um, Lee Sedol. Um, and nobody thought that this thing would beat him. Uh, and of course it, it crushed him because it had been playing Go against itself like, for the, a compute equivalent of the zillion years, right? It's just like learning and learning and learning, right? So it's creating its own data, as you said, right?

> Adam: Which is, like, a great solution to, to this problem. But it needs a scoreboard, right? Like, the reason that works is 'cause you...

> Don: You-- somebody has told it what is the preferable outcome.

> Adam: Yeah, like in a game, there's rules and you know when you win, right? So you can generate data because you can always figure out, like, "Oh, did I win?" Like, yes or no, right? Check, go, whatever. But, like, write me a tweet, it doesn't have...

> Don: There's no win there.
> Adam: Yeah, there's no, like, score or whatever, right?

> Don: Well, I guess you could extrapolate on looking at other similar tweets to seeing how much engagement there were on those tweets and being like, "These are, you know, favorable attributes for tweets that garner, you know, a lot of engagement. So we're gonna take your tweet and try and give it some of the attributes of the tweets that generated a lot of engagement."

> Don: So, like, that's the win, right? Is engagement.

> Adam: Yeah, but they need something faster, right? 'Cause these things need, like, a lot of data. So they, they started with this training, right? That became pre-training, and they added on this chat thing, the instruct. Now they add on this new step, which is, uh, reinforcement learning, so they call it RLVR.

> Adam: But basically, they need ways to have a, an action that we need the LLM to take, where we can verify if it got it right or not. Um, so can you, what's an example of something that's easy to verify if you got right?

> Don: Um, hmm, an example of
> Adam: Like math comes to mind, right? Yeah, so math- If you're like,

> Don: that has, like, a right or correct answer, right? Like, um, facts. We are asking about facts, so things that we know to be true.

> Adam: Or I think the most impactful one of recent years is, like, coding, right? Like, you can write code.

> Don: And it will work or it won't.
> Adam: It'll work or it won't, right? You can run the compiler, see if, if it worked.

> Don: There's some, there's some nuance there because, uh, you can write code that will work but isn't good.
> Adam: Yes, I know that. I used to work with you. I...
> Don: cheap shot.

> Adam: You shot. Yeah. And so the, the cool thing is that, um, they just lean into this, right? So this is a new way to generate data that OpenAI comes up with in their panic, and they kind of keep it to themselves. But if they can, you know, they can ask the LLM to, yeah, to, to come up with a solution to a bunch of calculus problems, and they ask it to, to, like, think out through all the steps, right?

> Adam: So let's ask it 12 times with random problems to, to solve this calculus problem and think it out step by step. And, like, most of them are wrong, but maybe one is right. And so then they take that one where it got it right, and they can feed that back in as training model, like update the weight. And they just start doing this in loops, right?

> Adam: 'Cause once they, they get it to successfully do some calculus, um, then they update all the weights. Now it's a little bit better, and they can give it more problems, get more right answers

> Don: Mm-hmm.

> Adam: Now they're doing this DeepMind, like Go thing, right? They can take their LLM and do like thousands and thousands of generations getting better at problems, as long as the problem has like somebody to say like, "Is this right or is..."

> Don: or not?

> Adam: So now they're generating their own data, right? So this, this becomes o1, uh, this GPT model, right? And so in a way, it's like they had this wall of training and they, like they hit this wall, and then they found just like a new dimension, right? So they can grow by generating their own data in another direction.

> Don: Yeah. I mean, that, that sort of sounds like going back to his, excuse me, going back to his analogy of how that's the fossil fuel of AI. It's like they've just come up with a more efficient combustion engine.

> Adam: Or a renewable resource, right? Because here the thing, thing, it's like you take the LLM and it can play its own games, and if it succeeds, you're feeding that back in, right?

> Don: Yeah.

> Adam: So it's renewable in that it's generating its own data if you have a way to score it, right?

> Don: Uh, the having a way to score it is still like the problem, right? The fossil fuel.
> Adam: yeah. Yeah, I can see that.

> Don: Because before you had a bunch of data and it was new data, and it would use that data to come up with right answers, and then we ran out of that data and now, you know, you're just finding a way to give it itself its own data.

> Don: But is there a plateau to that? There probably will be, right?
> Adam: So there's all these domains where you don't have a judge.

> Don: Because at the end of the day, it's still fossil fuel and you're still just working off a more efficient engine. It'll keep you going probably for, uh, like you've just extended or delayed the inevitable. The inevitable is it's gonna plateau and it's only gonna be able to learn so much from itself

> Adam: Yeah.
> Don: and you're back to square one.

> Adam: I mean, in the pl- places where you can verify the answer, it can learn. But okay, so in February, so now we're like coming close to modern day, right? So in February 2025, we haven't even talked about Anthropic, but Anthropic releases Claude Code. And, um, the cool thing, I don't know where it happened with them, and they, they've never confirmed it, but all of a sudden these LLMs, they don't necessarily start doing a lot better at all different trivia, but they just start getting super good at coding.

> Adam: And the, the theory that I think is pretty much confirmed, right? Is just like Anthropic builds Claude Code, but they can train on Claude Code as well, right? So they have all these problems, and then they can run Claude Code through it, and then when it works, they're like, "Good job, Claude Code," and they reinforce it.

> Adam: And so it gets better and better at coding. It's not necessarily better at all kinds of other things, but this is like a very clear signal. If we have a bug on this project and it can solve it, it learns to get better and better at these things, right?

> Don: Right answer is

> Adam: Or the right way to approach a problem or whatever, right? 'Cause it's like if you let it run and it comes up with a solution, you know, you're like, "Good." If, if you let it run and it doesn't, then you...

> Don: But if, if the, if the, um, if like the win condition is that the code works and they're like, "Oh yeah, this works," signed off, right? But like we were saying before, you can have code that works, but it's not good.

> Adam: Hell yeah.

> Don: It, it's like not maintainable, it's not readable, it's not scalable, right? And like those will-- it'll create more problems down the road.

> Adam: And then you'll need like new tests and you'll need somebody to score it.

> Don: and then you'll have to have it go and look at it again and rewrite it and then score it again based on different factors.

> Adam: Yeah, yeah. Totally, right? And so wait, where are we? Am I... And so that makes, but that makes all this synthetic data, right? If they have Claude Code run on a problem and it solves it correctly, then th- you know, they end up with this thing where it's step through things, right? They're creating their own data, as we said.

> Adam: Whether it, it's infinite or not, uh, doesn't matter. But so this is a big, this is like a second big breakthrough by OpenAI, right? They have a new way to generate more data. They kind of keep it closely held.

> Adam: But at the same time, right, the government is getting antsy about, you know, AGI, right? Like, uh, you know, the US is like, "I hope we get AGI and not China, and then they outsmart us and, and destroy the world."

> Adam: Um, maybe, or maybe the other idea is the government's just worried like, "Hey, this is gonna be huge industry. We want this industry to be American." Right? And so they start putting in place controls, um, on NVIDIA, telling NVIDIA like, "Don't sell GPUs to China. Like, we just don't want that." And then NVIDIA doesn't love that 'cause they're like, "We like to sell these things so we make a profit on them," right?

> Don: Right.

> Adam: companies can buy these NVIDIA GPUs, but they are, um, handicapped. So they're super good at doing GPU stuff, but they have a very low memory.

> Don: Well, they did that back for, uh, Bitcoin mining too. That's when it started.

> Adam: But now it's like, um, a ta- it's not a tariff, I guess, but it's like a export, uh, constraint. The Chinese just can't get the ones that you can buy here.

> Don: Yeah, there's, there's proprietary, um, processors meant specifically for AI that Nvidia makes.
> Adam: They, they're not allowed to sell them, yeah, to China.

> Don: Yeah. I think... You'd have to check on it. I think they are now

> Adam: They can sell some, but only the handicapped ones, right? So in China, um, there's this company called DeepSeek that we talked about at the beginning. This is taking me a lot longer to get through than I thought it would, but hopefully we're getting somewhere. Okay, so there's this company called DeepSeek, and they're just like this small Chinese lab, right?

> Adam: And they, they spun out of this hedge fund because the hedge fund wanted to do all this machine learning, I'm assuming, to like predict the stock market. They decide, like, "We're gonna build, we're gonna build our own AI," right?

> Don: Yeah.
> Adam: Um...
> Don: And because they couldn't get the Nvidia chips, they just made their AI model run on o-another architecture.

> Adam: Yeah. So they could get the NVIDIA chips, but not the really high-end ones. They could get the, the less high-end ones, right? Um, and so they couldn't do the same type of training. And so they couldn't get the H100, which is the Frontier Lab ones that cost like $30,000, you know, per. And you end up... In the server, they end up putting like eight or 16 of these in.

> Adam: So they're very expensive. I mean, they would've bought them, but they weren't allowed, right? So they could only get this one called the H800s that just are much less good at talking to each other. And the problem is you need a whole cluster of these to make it work. And so DeepSeek is like, "Hey, we gotta crack this code," right?

> Adam: And so, and so they do. Here, I want you to read something. Uh, here, read... They re- they released a paper about h- what they did, so here's one of the things.

> Don: Yes. Low precision-- Oh, sorry. Low precision training is often limited by the presence of outliers in activators, weights, and gradients.

> Adam: So this is one of their tricks where they, um, they were able to lower the bits. Like, it's like they're running like a, like an N64 game on like a NES 8-bit. Like, they were able to lower the bits without losing the, um, accuracy somehow, which let them get-

> Don: Like MP3s, right?
> Adam: Yeah. And then, um... able to do more with less.

> Adam: Yeah. And then they, they put this like... Read this one too. I don't even understand what this will mean.

> Don: Only 20 SMs are sufficient to fully utilize the bandwidths of IB and NVLink.

> Adam: So what happened there is these things were handicapped at how quickly they could network to each other, and so they found a way to use some of the layers of the GPUs sort of as like a network card, so that they could more quickly talk to each other. So it's like using 15% of the GPU as a network card.

> Adam: Um, and then they did this. Here, read again.
> Don: We employ customized PTX instructions and auto-tune the communication chunk size

> Adam: So basically they wrote... They figured out the instruction set, or maybe it's known for NVIDIA GPUs, and instead of using the normal like SDKs, they wrote in assembly how the instructions would work, sidestepping how NVIDIA does things so that they get performance speed up.

> Don: Right.
> Adam: And so they, they published this whole paper on this.

> Adam: They published this new LLM, and it blew people's minds. Let me see where I put this. I want to make sure I cover this all. So it was a cool paper, right? They did all this like low level stuff. Like if you're OpenAI, it's just like how many GPUs can I buy? Like pile up the truck, right? But in China, they couldn't get them, so they had to get all in the weeds.

> Adam: Like let's figure out how the assembly works on GPUs. Let's figure out how to hook these things up. It's like a, a more, uh, what's the word I want? Like it's a more gritty approach, right? It's like we're, we're constrained, so we need to come up with a different way.

> Don: Yeah. I mean, and that's how, that's how a lot of things were back in the early days of, you know, um, software development. Remember like we were like a lot of developers were constrained by like database limits, right? And like you had to be very aware of how many bytes of data certain fields were because you only had so much to work with.

> Adam: Yeah. And so they like applied all these tricks, right? So the government, like the US government tried to prevent China from getting a heads up by putting these constraints in place. But the constraints actually just cha- taught these Chinese companies how to, how to do with less, right? Maybe it even advantaged them because now they can operate on a, on a smaller budget. Um, so DeepSeek publishes this model called R1, right? And they publish this paper about it. Wait, I'm gonna skip through this. Where is...

> Don: Yeah, no, I, I remember when the, when this happened, they came out with like their, um, their DeepSeek, and it was like NVIDIA was freaking out because they're, "Well, if they can do this with their constraints, what's gonna happen to us," right? Gravy, the gravy train might be coming to an end here because obviously like, you know, we have all the unlimited hardware, and we can't perform as well as this.

> Don: It's almost like we should have been looking at how to optimize our AI instead of just throwing hardware at it.

> Adam: Yeah. Fuck, I feel like that word is misleading.
> Don: But like I-- We're the only game in town, so they didn't really care, right?

> Adam: Oh, yeah. Yeah, exactly. So they published in their paper that it cost them like $6 million to do this, uh, I believe. Oh, $5.6 million, which was a little bit misleading because they were only talking about one specific stage of the training. But that got published and people were using it, and they're like, "This thing's amazing."

> Adam: And meanwhile, OpenAI is saying like, "We spent a billion, and it didn't" Like and, and that...
> Don: We didn't get the same results.

> Adam: Yeah, we didn't get an improvement.
> Don: Yeah.

> Adam: Um, yeah, everybody freaked out because it's like OpenAI is flying high. They're throwing all their money into Nvidia. Nvidia is through the roof. You can't even get, you know, GPUs. So the stock market fell on Nvidia.

> Adam: I wrote this down. Uh.
> Don: Well, yeah, because the stock market's speculative. Yeah, all of a

> Don: we're speculating that this is now going to be, uh, like a new standard. Nvidia is not going to be, um, the holder of the keys to the garden of AI anymore.

> Adam: Yeah, everybody panicked, right? The NVIDIA stock fell. Everybody was like, "What's, what's going on here?" Other thing that happened, right, is when they published this paper and they released this model that they called R1, it contained within it, um... So, so one thing is this has to do with the moat, right? So the moat of GPUs is, is gone, right?

> Adam: I mean, it's not totally gone. They're still very important, but we found ways to work with less, right? The other thing is the DeepSeek people publish in their, in their R1 thing this whole, um, reinforcement learning idea. The OpenAI, this is their new secret, right? They're like, "Oh, we can give this thing rewards, have it think out, provide this feedback."

> Adam: So R1 uses the same trick. They, they came up with it on their own. "Hey, try to solve these problems, try to think it through, and we'll take all these results, and then we'll feed them back." And they publish exactly how they train it. The OpenAI's new trick that's gonna blow away the market, this Chinese company just,

> Don: It's just open.
> Adam: just put it in a PDF and, like, put it on GitHub, right?

> Don: Eventually, like enough people are gonna come to the same conclusion independently. I mean, that's how most inventions happened, right?

> Adam: Maybe, but, like, not right away, right? And, and...

> Don: Oh, right away. Yeah, I guess they were hoping that they could keep that secret a little bit longer.

> Adam: Yeah, and that's like, that's the, the, the tweet I sent you where it's like R1 is on GitHub because they, they put, they just put up a PDF, right? And they're like, "Here's how you do this. Here's, here's, uh, how we built this cool model." And the OpenAI people are like, "Shut up, man. Like, this is,

> Don: That's our secret sauce
> Adam: that's our secret sauce."

> Adam: And, um, let's go through it. Yeah, so they called it, uh, RL on verified reward loops, and they described this, like, multi-stage pipeline and that there was this, like, aha moment where they saw after doing this feedback that the, the, the LLM started to talk to itself and say like, "Oh, that seems like the wrong answer.

> Adam: Maybe I should try this." And in its thing, they're seeing like, oh, whether it's thinking or not doesn't matter, but it's starting to be able to put out reasoning loops of, like, following a chain down one path, backtracking, going down another. They're like, "Oh, we're onto something," right? So they get these reasoning loops where it's succeeding.

> Adam: They feed that back in, and they do this for like, um, I forget, like maybe thousands of generations, right? So it's, it's much like the, the Go thing. It's like thousands of generations of it generating a bunch of questions, verifying which are right, feeding it back in. It's, it's learning. It's generating its own data.

> Adam: And they just put the model out open weight for people to use. They put out here's how we built it, right? Because they're part of a hedge fund. Like, this isn't how they make their money. And it's like, oh my God. This is a crater into this whole, like, capitalistic venture of, of building these amazing models, right?

> Adam: This is a-

> Don: I mean, it's... I guess it's short-sighted to say, "Oh, we're going to come up with a method so that AI can self-generate its own learning data,"

> Adam: Mm-hmm.

> Don: and then say, "That's going to be what our success as a business is hinged on, is that nobody else finding the solution to this problem."

> Adam: Maybe, but like, I mean, that's kind of the whole thing, uh, uh, we're beating the, beating around the bush, right? Is because, like, on the one hand, AI models, they're amazing. Like, the work that they can do, it's ridiculous, right? But, like, it's just the most, um... It's such a powerful tool. But at the other hand, like, yeah, you create it, and then somebody else is right behind you, and then quickly the value of them is, like, is, like, going towards zero, right? Like...

> Don: Like, if you think way back into-- use like a, an older analogy, if you think way back in the day when, um, you know, they came up with TCP/IP,

> Adam: Yeah.

> Don: and if they had to wall that technology off and be like, "Only we know what TCP how it works," right? Somebody else would have figured it out,

> Adam: Yeah. Yeah, yeah. It's like networking, because networking is very much about connecting. But yeah, I get your point.

> Don: Yeah, it was a technology that, you know, they could have held onto it and said like, "This is how, this is how it works, and now we are the holders to anybody who wants a network. Proprietary technology that like makes networking work, and you have to pay us a license to use it." But other people are gonna figure that out eventually, right?

> Don: And then business model, right?
> Adam: alternative one that's powerful.

> Don: alter-- yeah, like an alternative one that's better or And then, or they'll come up with an open standard and be like, "Well, you know, everybody should use this because it's easier."

> Adam: Yeah, exactly. So if you, if you go back to where we started, right? We have this, like, pre-training that's actually really training, and then this, like, thing to make it chat-like, and then this thing to do this reinforcement to generate its own data, right? So, like, uh, DeepSeek figured out how to do this part, right?

> Adam: That nobody else could, and they figured out how to do it very cheaply. But, like, doing that first step of consuming the whole internet is, is still really expensive, right? And so, like, you could think like, "Oh, that's a, that's like a moat." Like, getting all this data and putting it together.

> Don: And the barrier in there is higher because you have to consume the whole internet, and that's something that's, like, logistically hard to do.

> Adam: Yeah, but enter Mark Zuckerberg, right? So at the similar time, I'm not sure the exact timeframe, right? Uh, Facebook, Meta, they start building their own base model. They, like, "We don't wanna be left out of it." And then when they release it, um, they say like, "Hey, uh, we're not actually in the business of, of being like a, an LLM-serving API or something.

> Adam: Like, we're, we sell ads about I don't know what their ads are. Never, never anything good, like weird stuff you should buy online.

> Don: Yeah. No, it's... I
> Adam: Marketplace, yeah. don't, I don't use Facebook.

> Adam: Yeah. And so they say like, "Hey, if you're a researcher, you can just, uh, download our model. Just ask for permission, um, and you can download it." And so they do that, and then, um, very quickly, one of those researchers downloads it and just puts it on BitTorrent because they're like, "Yeah, why not?

> Don: Well, yeah, why not?

> Adam: Why not?" And then Facebook demands that they, the Meta, I guess, demands that they take it down, and then, but it's, it's too late. And so, um, they change their stance and they're like, "Okay." Maybe this always was their stance 'cause they were releasing it for researchers to use, which these other companies weren't.

> Adam: They say like, "No, this, I mean, you can use this if, uh, for non-commercial purposes, just, just grab it and use it," right? And this, this becomes, uh, Llama. So this is like the first, I think, open weight model. If you have the GPUs that you can run this on, like you can just grab it and use it for free. So Facebook spent whatever, the $500 million to consume the whole internet,

> Don: And then they, yeah,
> Adam: and they're like, "Man, use it."
> Adam: Which is weird, right? Like, why would they do that?
> Don: I, I don't know

> Adam: So th- there's like this business strategy. Uh, let me see. I wrote this down. There's this business strategy, right? I heard about it from Joel Spolsky, and it was called Commoditize Your Complement, right? And so it's like if you, if you sell a product, and along with this product something else is used, if you can actually decrease the cost of that thing, it makes your thing more valuable, right?

> Adam: Like if electricity is super cheap, electric cars are more valuable, right? So if, if you're an electric car company, if there was some magic trick to make electricity cheaper, it would help the value of your car,

> Don: That makes sense.
> Adam: right? And so Meta's like, "We're not in the business of LLMs, but we're gonna need them," right?

> Adam: "We're gonna need them to like judge if somebody's spamming comments or, or whatever," right? "We don't wanna pay these exorbitant fees for OpenAI or, or whatever. We'll just build our own, and then 'cause it's not our business, we'll just give it away. And it also allows me, you know, probably to give the finger to these other companies," right?

> Adam: Just be like, "Hey, man."
> Don: Yeah, subvert them.

> Adam: Subvert them in a way, right? So that's what they did, right? So that erodes like another thing, right? Now the, the base thing that's very expensive, you can just get it, and maybe it's not as good, but, but it does exist, right?

> Don: Yeah, it, it creates a atmosphere of competition.
> Adam: And here's... Read this. This is what, uh, here, there's two things. Here's what Zuckerberg, uh, said

> Don: In the early days of high-performance computing, the major tech companies of the day each invested heavily in developing their own closed source versions of Unix. It was hard to imagine at the time that any other approach could develop such an ad- such advanced software. Eventually, though, open source Linux gained popularity.

> Don: And part two: Today, Linux is the industry standard foundation for both cloud computing and the operating systems that run most mobile devices, and we all benefit from superior products because of it. I believe AI will develop in a similar way. And that makes sense to me, right?

> Adam: This is saying like, yeah, Linux would cost so much money if you had to pay for it, but you don't 'cause it's free.

> Don: And if, if you try, if you made Linux and you tried to make it proprietary, eventually somebody else is gonna figure it out.

> Adam: And then that will be the one...
> Don: be the one that becomes free and more widely adopted.

> Adam: And then it's helpful, like from his perspective, he's like, "If we make the one that we give away for free and everybody else builds on it, we benefit from all of those things," right? It's like if you build some ORM internally that's like a crazy Dawn creation, you have to maintain it and whatever. But if you build one and then release it and the industry starts using it, they make improvements, and then you can pull those in, right?

> Don: it's like the premise of open source software.

> Adam: Exactly, right? Except he's not doing it, uh, nec- it's not necessarily for charitable reasons. It's like there's a

> Don: So there's a, there's an interest in, like, increasing their own business

> Adam: Yeah, yeah. Um, yeah, I forget where I am. So now-- So yeah, uh, what were the original tweets again? You ha- Or the texts that I sent you. Did we-- Have we answered any...

> Don: The original tweets?
> Adam: Original- I guess there were texts. Like I wanna see if we have, um...

> Don: Yeah, and no, no, I think we have. We've, we've covered it. Like, there were, there was like, um...

> Adam: Okay, so read the first one and see how we've done.

> Don: Where the OpenAI president says, "I think of Spud as a new base, as a new pre-train." And then there was, like, the Google memo that was like, "Guys, we don't have any moat, and nobody does."

> Adam: So the moat one I think is very clear at this point, right?
> Don: There's no, there's no s-s-secret sauce.

> Don: There's no special sauce. Everything's open. You can, you can get a model. It's all, it's all out there for people to develop. There's no, um, there's no reason why somebody couldn't make our product.

> Adam: Third one?

> Don: Those were the only two you sent me. Oh, it is, yeah. Like, it just reinforces... I think it's related to the no moat, right? Because, like, R1 is on GitHub, Llama's on Hugging Face, and what's this 880 billion for?

> Adam: Yeah, so R1 we now know, like R1 is the... Well, you explain it to me, 'cause hopefully I've,

> Don: R1 was the model that, um, that DeepSeek, um, came up with. So it is, it has the more, um, efficient, uh, algorithm because they were constrained by hardware restrictions. So they came up with a, with, like, a better, a better way of doing it that wasn't locked into, like, you know, Nvidia's model.

> Don: And, uh, Llama was the, was the, uh, Facebook training model that had all of the internet included in it, so you didn't have to go through all the work of, of combing the whole internet. So if you have both of those, you basically can make anything that OpenAI has.

> Adam: then I think the only thing we haven't answered is like the very first part, right? Which is like Greg Brockman being like... It sounds like he's saying, "We're two years, we're two years ahead of everybody else." Which is, which isn't, uh, in- which is the opposite, I guess, wouldn't you say, of these things?

> Don: Oh, can we see it again?
> Adam: Uh, so I should remember Matt 3.5. Like what he said?

> Don: It was a long time ago. Oh, the, the, "I think of Spud as a new base model," like a new, a new pre-train.

> Adam: Yeah, so this is like, this just happened, right? So this is...

> Don: They came out with a new... So is that, is that their, uh, is that their secret sauce now? It's too close

> Adam: Yeah, so, uh, let me see here. So I think that's the only part we haven't answered, right? Let's see. Why can't I find it?

> Don: So like a pre-trained is the model before it has any data.
> Adam: I

> Don: Yeah, so that's like the foundation. So they've come up with like a more efficient foundation for like how to, like how, like the actual guts.

> Adam: don't know. Well...
> Don: that what you mean by pre-trained?

> Adam: So that's what he said, right? Is like, um, so they have code names obviously. So Spud, I mean, you're, uh, I don't know. You explain, explain, explain why software companies have, uh, weird names for things internally.

> Don: Explain that.
> Adam: No, but like, you know what I'm...

> Don: Uh, naming is hard, so you just come up with something ridiculous usually. I mean, not everybody makes cool code names. Like Microsoft's horrible at it.

> Adam: Longhorn was one. I don't know what else, but yeah.

> Don: Well, I mean like... Well, I guess their code names are okay. It's the actual names of the product that's...

> Adam: You should just keep, you should keep

> Don: screwed up Xbox really badly, right? It was like Xbox 360. Then it was, you know, Xbox One X. What does that mean? Then Xbox Series X and Series S. Like they just can't figure it out.

> Adam: Microsoft has this problem where they, yeah, they name everything the
> Don: Sony's just like, "Hey, numbers, man." Right? Like one, two, three, four. It's not hard.

> Adam: Somebody said that Microsoft has like- 35 products called Copilot now. They've renamed
> Don: What
> Adam: Usually they, they find a new name and they're like, "Everything is that name."
> Don: heck? Three things

> Adam: Yeah. Okay, so codenames, just an internal name, right?

> Don: Yeah. So that you can-- It-- You don't have a name for the product because that's gonna be very much up, up to like the marketing guys, right? So you wanna refer to the product behind the scenes as a development team. So you come up with a name that you can call it that's not related to its marketing because that, that'll be figured out later.

> Don: And, you know, marketing has its own, um, factors on what makes a successful name and what doesn't. So they're not gonna trust developers to come up with that.

> Adam: And then so, so Spud... So Orion we talked about, that was like their $500 million and then a billion dollar run that just didn't amount to anything. Became, it became 4.5, but then they, they pulled the plug on it. So Spud is one of their new models, and so Brockman in that video I shared was like from a couple days ago talking about Spud, their internal model, and then they released it, so it, it became GPT 5.5, right?

> Adam: So that, this is like literally... When did it, when did it release? Six days ago they released GPT 5.5. It says, "A new class of intelligence for real work." Okay, well, like every time a new, they release a new model, they say revolutionary,

> Don: Of course, yeah

> Adam: But there's some interesting things going on here, right? And I think his quote is the only thing we haven't unpacked.

> Adam: So let me go, 'cause I lost track of where we are.
> Don: It's the new base-- It's the new pre-train.

> Adam: It's a new pre-train, right? But like, so, so what is it? Because like we discussed this problem wherein they keep-- they tried making them bigger, but there was no good data, right? Like they made one 10 times the size and, and it wasn't better. Now

> Don: Missing returns.
> Adam: diminishing returns, and now they have another big one. So what, what is their secret?
> Don: Yeah. Well, wait a couple weeks. You'll-- It'll get leaked or you'll figure it out.

> Adam: Um, 'cause there's this other problem that happens, right? Uh, so they release a new model, right? And, and if you're, if you're Meta, you just release it to everybody. But it, but if you're OpenAI or whatever, you keep it for yourself.

> Adam: Sorry man, I keep losing the plot. Um, let's keep going. So there's this process called distillation, right? So if I am building a new model, I have this 4.5, let's say, that, that was super huge, very expensive to run, and was like a little bit better. Well, I can chat with it and similar to this reinforcement learning process, I can take that chat log and I can take a smaller model that's not giant, and I can train it on that, right?

> Adam: And so it's learning from the bigger model
> Don: Oh, okay.

> Adam: Right? It's like it's teaching a small model that I can run, you know, at lower cost, you know, the great answers that the bigger model had. And like it can't learn it all because it's just, it's, it's not as big, but it will get a lot closer.

> Don: You'll get the important part.
> Adam: But it'll get the important part.

> Don: Like, uh, it's like a, a senior teaching a junior, right?
> Adam: Yeah. Like some of this is gonna...

> Don: Went through some, the lab,
> Adam: Seen some stuff. seen some
> Adam: Yeah.
> Don: You don't have to do all that. You don't have to make all my mistakes. Just do this.

> Adam: Yeah, and so they, they call this like distillation.

> Don: And if it's like my son, he won't listen to me. He'll make the mistakes anyway, and, uh, then he'll be like: "Oh yeah, it turns out you were right."

> Adam: That's, that's the learning process. But like the, the big labs do this themselves, right? There is like GPT-4.4 and there's like GPT-4.4 Mini. And Mini costs less and it's still really smart, but it's much smaller and faster and because it's like, uh, they took this big model and they distilled it. They got all these important lessons from it and gave it to the small one.

> Adam: Well, OpenAI and Anthropic made all these allegations against DeepSeek and other, um, open weight companies that this is what they're doing. Because whenever there's like a new super smart model out, six months later, there's an open weight model that, that seems just as smart.

> Don: There.

> Adam: The only thing that you need to do this distillation really is the, is the logs of chats from these smart models, which is in fact their product, right?

> Adam: So like why can't you, if you want to make a smarter model and I have one, just like have lots of chats with my one and then train your model on it. So it's even more like competitive pressure, right? If I come up with a really smart model, uh, by definition you can use it to make yours smarter, right? So this is another, uh, moat problem I guess, right?

> Adam: And if you look at OpenAI, they have these thinking models, but it won't actually tell you what the thinking is, right? If you use DeepSeek and you ask it a question and you look at the thinking, you will see like pages of it like reasoning through. If you look on OpenAI, um, it will just kind of have like summaries of the thinking it's doing.

> Don: Mostly a bo-
> Adam: The reason for that, right, I mean, g- do, do you know what they're...
> Don: Well, they don't want people to know how it's thinking, 'cause that's, that's their trade secret.

> Adam: That, that's their secret sauce, right? And so even without that black box, they're still alleging, I mean, and, and I, I don't doubt that they're, they're not... I don't think they're lying. That these Chinese labs and other open weight companies are just using their service and using that to train their models because like why not, right?

> Don: Then you can use their models and you can see exactly how it's reasoning.

> Adam: Yeah But so every time they come up with a super smart model, like a couple months later, probably there'll be a new smart model from the open weight companies because it's easy to extract things, right? It's like the problem of MP3s. Like it's easy to copy this information. Not as easy as an MP3, but like sort of easy.

> Adam: Yeah. Right? Okay. Um, so I just called that the moat is leaking. Yeah.
> Don: Mo-

> Adam: 'Cause like they try to build a moat, they build this new model, they try to protect it, but like, uh, it just keeps getting worse and worse, right? Um,

> Adam: Okay. Let's just pause. I have to pee. But I'm almost gonna wrap this up, I swear. I feel like it's taking me a long time.

> Don: Was just checking on what was going on where-

> Adam: Do you need a break or? Ooh. How was work? It's going okay. Uh, you ready to keep going or no? Yep. Okay. I mean, where are we? So you, you tell. I think I've taken you through a lot of stuff. Give me the summary of where... So we started with the quotes. Okay, I'll... The quotes were...

> Don: Sum-summarize the last, uh, the last couple hours.

> Adam: Yeah, summarize the last couple hours, right? So I sent you this thing. I was excited, right? There's Brockman saying like, "Hey, I think we have a new moat." But then there's others saying like, "There is no moat." Uh, w-where have we gotten here?

> Don: Uh, so to-- in, yeah, in summary, it, um, it looks like they are-- OpenAI is on a never-ending quest to try and come up with some kind of secret that they have over ev- over their competition to remain competitive. And that may or may not be true, um, from the memo that says actually there's nothing.

> Adam: Yeah,

> Don: That's just spin. And then we have a history of them trying different approaches to like, "What can we have that's our trade secret that nobody else will figure out, but that people just keep figuring it out?"

> Adam: and I think, like, it's hard. That's a great summary. It's hard, right? Um, to be at the, the forefront, right? Because coming up with the next breakthrough is gonna be hard. But copying that next breakthrough is so super easy, right? Like, it's super easy. And so that's kind of-- So the Google memo is, is not new.

> Adam: The Google memo's from 2023, but, but like that's kind of what it's about. There was a, a researcher inside Google, and when, when Llama came out from Meta, right? Originally, it was, they didn't even say, like, "We're giving it away for free." It just leaked, 'cause people were like BitTorrent or whatever, right?

> Adam: And this guy was like, "We're spending all this money training these models, and there's just one you can get on BitTorrent," right? And so he, that's what he was saying, like, there's no moat because, like, at the end of the day, it's just this very shareable form of data. Like, the AI is this data that can be spread around.

> Adam: You c- you, by chatting with it, you're extracting information that could be used to train another model. Like, there's no way to...

> Don: the trade secret can't be the thing it's giving away,
> Adam: Yeah.

> Don: right? Like, that can't be the thing that you want to be your trade secret. It can't be the thing that it actually divulges every time you talk to it. It's not the-- That's not the place to look for it.

> Adam: It's hard, right? But they're clearly building. Like, each step is amazing, but, like, the value quickly evaporates. There's value for us.

> Don: It's because it's intangible, right? It's, uh, they're trying to make something intangible be, be their trade secret. But, like, a trade secret is something that you do that no one else can.

> Adam: So, like, what can be... So if we go back to the 880 or 850, like, what can be... Where's that value hiding, right? Like, what, what do you th-

> Don: Oh, I think a lot of investors are asking as well.

> Adam: But, like, I, I'm not so negative on OpenAI. I think they could be a very valuable company. But where, where is that value? Like, I mean, do you... If you thought it was valuable, where would you think the value is?

> Don: Um, ads in your ChatGPT.
> Adam: That's the worst. I don't want that.

> Don: That's-- I think they're talking about it. Like, that's how they, they have to monetize, right?
> Adam: Well, but, like, there could be, um-

> Don: People like using it. There are a lot of people who are using their product. Though they're all, they're... Even though there, there are alternatives. So

> Adam: Brand loyalty.

> Don: yeah, brand, whatever, but, uh, it just means that you're gonna have to meet them where they are. Like, where are your users? Well, what's the good way to try and get some money?

> Don: They're not subscribing. We, we do have subscriptions.
> Adam: Yeah.

> Don: I don't think the, um, the adoption of the subscriptions is where they want it to be.
> Adam: I mean, I'm a subscriber.

> Don: Yeah, but I think that, like, overall, the money that they get from subscriptions isn't at the levels that they would need in order to call it a success.

> Adam: Well, and the API usage is huge, and they're...
> Don: So ads, man.

> Don: That's what it, that's what it's gonna be. You, you wanna use-- You're a subscriber, so maybe not, right? But a lot of people are using it for free. Maybe there's just, like, an ad in there that to

> Adam: I don't know. Businesses,
> Don: prompt

> Adam: businesses are using... Like, I think if you look at it frozen in a moment, right? Like the amount of spend that my company is spending, uh, like, so it's Anthropic, but it could easily be OpenAI, just, just for like coding subscriptions, right? It's massive. Like the amount of money we're pouring into this company is huge.

> Adam: Um, so I think at any given moment, like that's real, right? They're making a profit off that. But the challenge is, yeah, that it, it can quickly diminish when there's competitors and like...

> Don: Well, if there's an open source alternative as well, right? Like, w- like, why would your business keep paying a subscription for hundreds and hundreds of dollars on credits when they could just, you know, use this open source alternative that's maybe even locally hosted?

> Adam: Yeah. Or just like there's a company that hosts it, you know, at cost 'cause they didn't have to build it, right? The open source model, they grab it. Lots of those exist, right? Um, yeah, so I think we've gotten to the key, right? So it's a Red Queen's race, right? There's... Have you ever heard this term before?

> Don: Yeah.
> Adam: I love this term.

> Adam: Um, so it's like "Through the Looking Glass" from, uh, "Alice in Wonderland," and the Red Queen has a race and they're running, right? And Alice says like, "Why aren't we moving?" Like they're running and it's like they're on treadmills and they're not going anywhere. And Red Q- the Red Queen says like, "Oh, here, like you have to run as fast as you can just to stay in the same place.

> Adam: Like if you slow down, you go backwards, but as fast as you run, you stay in the same place." And this-

> Don: No one can ever win.

> Adam: Yeah. Like as soon as you have an advantage, like that, uh, keeping that advantage requires working just as hard as you did before, right? Like it's a great metaphor for, um, yeah, f-for this process, right? It's like, okay, every year or so, like OpenAI is coming up with a new breakthrough, um, that lets them push the frontier, or Anthropic is, right?

> Adam: But they have to do that every year. Soon as they don't, right? It's like they're always six month ahead of the competition, so they always need to come up with something new because given six months, like they don't have that lead So it's like they have to run as fast as they can. But if they're in that lead, it's, it's amazingly valuable, right?

> Adam: Like, so the open weight models right now are all, um, just like, let's say, six months behind. Maybe, I don't know about this new release, but previous to, to, uh, Brockman saying we're two years ahead, the, the gist is kind of like the open weight models are six months behind, right? But s- in that six months, like the model's got so much better that everybody's paying for the premium service.

> Adam: So it's like you have to keep climbing that curve. You have to run as fast as you can, making things better and better, or you won't get my money every month.

> Don: Yeah. Well, it's like movie theaters, right? Like they, um... You can go see it in the theater, it's very expensive. You get to see it first I-- there's a lot of people who just wait

> Adam: Yeah.
> Don: and

> Adam: If you wanna be six months behind, you can use a cheap model and it's fine. But right now the curve is so high that it's like, no, you gotta get on the new thing. Everybody feels that way. If that curve flattens out, it's over, right? If that curve keeps going up though, like, oh my God, who knows where we're gonna end up?

> Adam: Like, they're so smart right now, right? Like how, um, valuable will they get, right?
> Don: they're making in order to keep

> Don: their investment. Kind of

> Adam: Yeah, kind of better." Or is it like a revolution, right? And, and who knows, right? I haven't heard people talk about it as a revolution. Um, but the news came out. So SemiAnalysis, who we talked about before, they said, um, they said this is the first new scale-up in pre-training since GPT 4.5, bigger model. Um, so they're back on the curve, right?

> Adam: So this curve that we followed this curve up so far, and then they could never get past it. Now they're claiming we're up. We, we got past this wall. Ilya said there's nowhere else to go up here, but we,

> Don: But there is

> Adam: we found a spot, right? Ilya left the company. We're here. We found a way, right? There's these two founders, one the, the engineering guy and one the researcher, and the researcher left and said like, "Fossil fuels have been exhausted."

> Adam: But they're saying like, "Hey man, no, actually it's still going. We found something." So like what, what are their fossil fuels? Um, and one interesting thing is usually these GPT models have been getting cheaper and cheaper over time. This 5.5, uh, that they just released, uh, costs four times as much per token, per conversation.

> Don: Okay. So it's obviously gonna be more of a moneymaker then.

> Adam: Well, maybe, right? But 4.5 was also super expensive, and then they pulled it, and the reason is, um, I actually made a chart, right? Like these things get bigger. Like they just become more expensive to host. Like here's a chart, right? This is a log scale. Like so all the models up until now have been in this less than one trillion tokens.

> Adam: Uh, no, I don't think tokens is the right When they tried to make this 4.5, it was whatever, like seven, you know, an order of magnitude larger. It was like, yeah, this is okay,

> Don: Yeah.
> Adam: This co- they pulled it because it cost so much more, Than delivering comparable results.

> Adam: Yeah. Now they've released this 5.5 that's on this giant scale, and you can tell it's on this giant scale because they're not like, "Hey, it costs the same and it's way better."

> Adam: They're like, "No, man, this costs more." Like this is a, this is a big 'un, right? This is a chunky model, the biggest we've ever shipped. But they're not saying like, "Oh..."

> Don: The results be, like, compelling enough for somebody like yourself
> Adam: Is it worth it, right? that's gonna be paying four times more

> Adam: Four times more is a lot, right? So I don't know, right? And like whatever, the podcast will go out. Somebody's listening to this and it's a year later, um, and we'll know, right? But like it doesn't matter 'cause this is the next one and the next one and the next one The race keeps going, right?

> Adam: Like somebody... If this one's amazing, like somebody else will knock it off with a, a bigger open weight model. And, uh, this, this whole thing, right, it makes me think of the, um, the railroads. This is before my era, but I've, but I've heard the story, right? Where the, the US Congress decided that they're gonna sell these land grants, all these acres of land all across the US to build a railroad, right?

> Adam: And it led to this, like, boom. There was all these promoters like selling the land, and then these companies started up to buy tracts of land to build railroads. And it became this huge like financial bubble. Um, everybody was getting rich. You know, you own a railroad stock, you're gonna be worth so much money, right?

> Adam: It was the hottest asset. Everybody wanted them. Um, and railroads are real and valuable and like it was, it was a super cool thing, but there was too many of them and, and they promised too much, and they were all competing with each other, 'cause like if you have one railroad that goes across the US, like they can charge whatever they want.

> Adam: But if, if you have three, just fight each other tooth and nail, right? It's the exact same problem. And so it all, um, kind of fell apart. Like a lot of the companies went bankrupt. Um, a lot of it didn't work out. The Northern Pacific couldn't service its debt. 89 of 364 US railroads filed for bankruptcy in, in one single year, and then everybody panicked and kind of the industry moved on.

> Adam: But at the end of it, they had like all these railroads. They were legit value. They helped people get across the country. And like some of the investors... 'Cause like the question you were saying is like, "Well, why is anybody investing in this," right? Like JP Morgan, he made his fortune investing in these railroad companies.

> Adam: Like almost all of them went bankrupt, but the ones that survived were like so valuable that it was worth it, and he became even more fabulously rich than he, than he was before, right? Like the capitalists will be fine. The companies, probably a lot of them won't survive and like it's gotta be hard, right?

> Adam: It's like literally they're, they're racing, you know, as fast as they can. But at the end of it, like we all got all these cheap railroads. Well, I, I don't say we, like we're Canadian, but like the world got all this capital poured into these resources that led to like cheap ways to get supplies across the country, right?

> Adam: Like that's where we are i-in my mind. Um, I don't know. Does that make sense?

> Don: They built the infrastructure, and that infrastructure can be reused, um, later on. It's kinda like how, um, here in Canada, like Bell Media, the Bell builds the infrastructure, um, for a lot of, uh, our telecommunications. But like a lot of other companies will use it. Whether we're being charged a fair price is another podcast. I, I don't know if they are, but, uh, that, that it leads to a lot of problems, right? Because like Bell owns it, so like...

> Adam: Yeah. Yeah. And like in my mind, and, and Bell is monopoly so it's a little different, but like in my mind, right, like we're the beneficiaries. I, uh, for my work, I set up like one of the latest open weight models on AWS, like on a, a GPU server that was... I mean, it's expensive to run 'cause GPUs are in demand.

> Adam: But like I can do that, right? I could not get a subscription and use this open weight model from a, a number of providers, or I could just pile up some GPUs here and, and run it or, or whatever, right? I have friends who will say like, "Hey, th- this is all a trick, right? The OpenAI gets us addicted to coding using these coding agents, then they'll like jack up the price and everybody forgets what coding work-"

> Don: That's what I was, that's what I was, um, like worried about with like, uh, like I always caution when, when companies are using it for, for coding. It's because, um, it's, it's a, it's a risk for your company, and you wanna limit the exposure that you have to that risk. And if you are paying, um, you know, Claude, you're paying, um, Anthropic a certain amount of money, like say $600 or something a month, and you have all your developers using it.

> Don: If they start relying on it, then the risk is that Anthropic could jack the price by four times.

> Adam: Yeah, but I'm saying, uh, hopefully, uh, I'm showing why there's less of a concern.
> Don: If you can jump to a free model.

> Adam: Because the free models are always just a little bit behind. These companies are actually fighting tooth and nail with each other. If both Anthropic and OpenAI collapse, like we'll just lose the latest six months because everybody's racing to keep up.

> Adam: Like these things are not going away. You can, you could torrent that Llama version, like it's not at the lead anymore, but people use that Llama as the base model. They add all their training on. They, they do the distilling that Anthropic and whatever is mad at. And like if all of these companies explode, we still end up with, with just like the open weight models of six months ago.

> Adam: And there's a bunch of companies that host these, and you can use like OpenRouter.
> Don: Already out of the bag, right? Like everybody-

> Adam: Cat's out of the bag, this isn't going away. This is the new reality. Like, uh, you shouldn't say like, "I'm not gonna use the railroad," because most of those railroad companies, uh, went bankrupt. Like you're actually lucky those companies blew a bunch of people's money, and you get to use the railroad for cheap because they were dumb and built three side by side, right?

> Adam: Like we are the... It doesn't always seem like it because the job market is kind of fucked up by the AI growth, but we're the beneficiaries of this technology, I think. I mean, Greg Brockman will be fine, like he's the CEO of a, a billion-dollar

> Don: Yeah, I don't think that we have to worry about...

> Adam: Yeah, I don't think we have to worry about him, but I don't think... Yeah, I don't know. I don't think these companies are the enemy. You may not like them or their approaches, but like they may not survive, but these LLMs will. Like it's not, it's not gonna disappear.

> Don: I think there's a,
> Adam: Bring, bring the mic closer.

> Don: there's a more nuanced, um, uh, conversation to be had whether the big companies, like you might not-- like people don't like them for a lot of, a wide breadth of reasons and not just that one specifically.

> Adam: Agreed, right? And if you, um... I mean, maybe people would have less objections to a model that has consumed all of the internet without asking permission if it's just some free model that you can torrent and, and run. Um, I don't know. I don't know.

> Don: Yeah, I think if there, there's a question of like resource usage and, you know, um,
> Adam: Like

> Don: like, uh, utility usage and plant usage and all that stuff, right? That goes into, goes into AI as long, like, as well as just, you know, the things that we've discussed.

> Adam: I feel like, yes, I mean, people have... Yeah, no, I mean, true. Crap.

> Don: Like when, when the whole premise of AI up until this point is just throw more resources at it, we've gotten to the point where the resources that it requires

> Adam: Are

> Don: problematic for everybody, right? Like it's gotten to the point where it's, it's breached just like our industry. It's actually like there's political, um, repercussions for, for AI data centers and, and things like that, right?

> Adam: you- Yeah.
> Don: 'Cause just the, 'cause they consume so much. It's, it's an issue.

> Adam: Mm-hmm. Yeah, I don't know. But I, I feel like... Yeah, like the, the thing that I wanted to draw attention to is that, um, yeah, these things aren't going away. Even if the companies collapse, they're still gonna be out there.

> Don: Result of their work still exists. Yeah.

> Adam: 'Cause it's like, it's a combination. Like we have these two people, Ilya, uh, and Greg Brockman, like the engineer and the ML researcher, and like a lot of this is about financial capital and how you build a data center and stuff.

> Adam: But really it's about these two people and these two things, like, right? Like the Ilya came up with the ideas for how to build this kind of reasoning machine, and the Brockman-type people come up with ways to like actually scale it up and turn it into a, an engineering thing. And you can hate all the capitalism around it, but like it's not going away.

> Don: Well, the capitalism is the reason why it's not go-- The capitalism isn't the reason why it's not going away.

> Adam: The reason it's not going away is 'cause this is a legit new discovery of a, a way to, um, harness

> Don: And it's also breached capitalism, right? It's made its way into the open freedom data of like, of like data sharing, right? Like it's, it's open source. It's out in the wild,

> Adam: It's out in the
> Don: owned by everybody. wild now. So it's-- Yeah.

> Don: That's why it's not going away. It's not going, like the, the capitalist companies aren't the reason why it's not going away.

> Don: They would very much like it to be the owners of the technology that if they collapsed, it did go away.

> Adam: True, true, yeah. Like you'd love...

> Don: but the reason why we're insulated from that and we get the benefit from it is because other open source repositories and stuff have taken it up. The

> Adam: Yeah. Yeah, but for less than reasons, right? Like Meta open sourced it because not for some grand reasons, but to, to hurt their

> Don: people that are hosting the open source, the reason why you can get that model for free
> Adam: Yeah.

> Don: is not because of a company.
> Adam: Well, it is, it's because of Meta and to a certain extent, or because of DeepSeek.

> Don: Well, like they could go away,
> Adam: They gave it away, yeah.

> Don: right? But like the, the people that are hosting it and sharing it and stuff like that, and the reason why it exists outside of those companies is because of people that maintain open source repositories and things of it.

> Adam: But a thing that I think is cool that I'm, I'm guessing you'll disagree with and, and a lot of people might, right? Is like, so you have the railroad, um, I don't know what it was called, the railroad bubble, let's say, right? And all these companies and all these investors, and some of them are shysters and some people lose their shirts.

> Adam: Um, but we benefit from that, like because we got the cheap rail. Like people lost their shirts. People worked hard on things that didn't pan out. Um, and, and we get the rewards. Like...

> Don: Yeah. Here's a question for you. We have, the, the United States has a, has a, a very large rail network, and it's very complicated and probably not, um, efficient because of the reasons of everybody who's competing and rails and... But why does the United States not have high-speed rail?

> Adam: I mean, they needed-- Yeah. It's like, it's funny 'cause these things where capital... These things where companies compete and it's like a frothy bubble and everybody's super excited and, and pours all their capital in. Um, it can be good if you sit it out and if the, the things they're creating actually benefit the, the greater world, that's great. But like it's not, um... It, it requires a certain

> Don: And I think you're kinda glossing over the whole rail thing. Like, people died trying to make that rail, right? They had, like, people dying to, to lay down the rail. Like, there was a price paid in, like, human lives. Like it's, yeah, we have cheap rail, but because of those companies and their, you know, their capitalistic greed, they, like, killed people to, like, make something that, sure, we have, like, a, like a cheap...

> Don: But we could've built that rail anyway, right? Like...
> Adam: glossing over people's death.

> Don: Well, I mean, like, that's the thing. Like, a part of that, that era was, like, the robber baron era of the United States where they were trying, everyone, like these, these, like the elite class of rich were, like, trying to build railroads, and they had no, um, regard for the risk or the damage that they were going to do.

> Adam: Yeah, but let's pull this apart. So the, the robber barons like, uh, Carnegie, um, you know, like they used monopoly control to like extract higher prices from people and like fill their own pockets, right? Uh, this is basically where monopoly rules and stuff came into place. But the railroad was, was the opposite, uh, more like what's happening here, where these companies had no protection from each other, and they were just fighting it out so aggressively that eventually like most of them just die.

> Adam: So the, the, um, the fi- the, um, the benefits in such a case, right, are the people, right? Like not necessarily if there's deaths. Capitalism works well when companies are fighting as hard as they can to, to get, you know, the best product, right? That's when it works well. When it doesn't work well is, yeah, like the robber barons when, when things are protected, when, when they're like carving up territory and forcing out competitors.

> Adam: But when you have competi- when you have companies fighting tooth and nail against each other, you know, to see who's best, uh, there's actually a lot of value produced there.

> Don: Um, I, I mean, that's debatable. It's whether the value is accessible to people outside of the system. Like if, for instance, if the AI models that we have today weren't open source and there was no open source and they managed to keep them under wraps, would we have that benefit?

> Adam: so if, if there was no, uh, open source version, right? If Meta-

> Don: The moats were intact, right? And like there was no way that anybody outside of these models could, could figure it out, and they were reliant on those handful of very rich, very large companies.

> Adam: Yeah, but the point is the moats aren't intact, right? Like if you look at the
> Don: Exactly.

> Adam: if one company could be like, "We're the only people who build the railroad," yeah, we'd all be screwed. But because there is no moat, 'cause anyone else can build a railroad, is what leads to the two competing and leading to very cheap freight

> Don: Have a free flow of information. That's what is useful, right? That's what's made this useful to everybody.
> Adam: Yeah, and that's why like the, the, um,
> Don: Not a capitalistic idea. That's, that's what I'm saying

> Adam: know... Well, I think it absolutely is, right? The, the idea is that you have to compete, right? Like the, the robber barons, the problem with that was they built monopolies. They, they, they used what were later determined to be illegal methods to, um, prevent them from having competition, right? When you have healthy competition and you're just fighting it out with each other, um, the only way you can win, right, is to do a better job than the other guy.

> Don: Or buy them.
> Adam: Or buy them, yeah. You know, 'cause that's, that's where it inevitably leads, right?
> Adam: Well, in this case it's the opposite, right? 'Cause we started with one company, OpenAI, and out of

> Don: Given that we're in the conflict stage, potentially, who's to say down the road, right? There'll be one giant company that controls all the AI.

> Adam: Well, yeah, but there can't be because there's these open models. Anybody can use them.
> Don: 'Cause there's no moat.

> Adam: Yeah. You're saying the moat is not part of capitalism. I'm saying it is.

> Don: Because if the, a capitalistic ideal is to actually have, like, control the, the property, right? So if you don't have control over your product and other people can offer it for free, that's not, that's not capitalistic. It would be if they were charging for it. So like if somebody's-- like all these other models that are open source, they start charging money, that's capitalism.

> Adam: Okay, but the railroads, like nobody-- It wasn't free. It was just they were competing with each other on the lowest price, right? And it, it's the same with like even if there wasn't, um... Like so right now there, there is open weight models, right? But they're not free. You need probably $100,000 worth of GPUs to run it, right?

> Adam: So the open weight models you can use from companies that will host them and charge them. So it's not, it's not free, right? Like, uh, I use OpenRouter. You can pay them and they will route to different models. Or, uh, there's like, um, Groq with a Q. They host a bunch of models and, you know, these are capitalistic companies making money, but they're putting downward pressure on OpenAI, on Anthropic.

> Don: In that case, what you're paying for is hardware Like you're, you're just paying for access to hardware, but you're paying for the AI model. You could use that hardware for anything.

> Adam: Yeah, but like the, one of the like, um, what do you call this? One of the like founding principles of like, uh, capitalistic, uh, economics, right? Is like with strong enough competition, um, the like profit approaches marginal cost, right? Like the more competitors you have, like you have a marginal cost of doing an activity, right?

> Adam: And then you have your profit on top. And the more competitors you have, the more that shrinks until you hit marginal cost, right? So in this case, the marginal cost is the hosting, right? So the more competitors you have, the closer that gets to zero Right? And then you're just paying the hosting cost, right?

> Adam: Because there's so many competitors here, because the models are open, we're very quickly going to that profit shrinking to zero, right? So it's like the, the economists would say, like, in a, in a perfectly fair competition, uh, you know, the cost of something would be the marginal cost to the business. There would be no, uh, profit.

> Adam: It would be charging at, like...
> Don: Yeah, in a perfectly fair competition, but like that's very rarely what happens.

> Adam: For sure, right? For sure. But like, uh, that, that's my point is this is a very interesting case where, like, we're, we're approaching that perfect competition, right? There's all these companies fighting tooth and nail, and because of that, their margin is, like, pushing down so aggressively. It's the same with these railroad companies competing against each other because, like, one was perfectly equivalent to the other.

> Adam: Like, if you need to go from Pittsburgh to whatever, like, you don't care if you're on the left track or the right track. It's, like, nearly perfect competition, right? It's the same here. Like, if, uh, I mean, people are differentiating with newer and newer models, but then people are catching up, right? And so, like, the differentiation is very small.

> Don: Went out of business, okay?
> Adam: These ones very well might, but we will be left with these models.

> Don: And then like a few companies stepped in to offer that service, right? So like if you take a train now in, uh, in the United States, I mean, what are your options, right? Like Amtrak.

> Adam: Yeah, sure. Amtrak is a, is like a government-run thing though, right?

> Don: Yeah, it's like a-- I think it's subsidized. But yeah, that's what I mean. Like, so like many companies were just replaced by one.

> Adam: Yes, but you got this railway built.
> Don: Yeah, like the, the physical tracks.

> Adam: Physical tracks, right? It's the same as the physical... I guess it's not physical. Like, these base models are incredibly expensive to produce.

> Don: Right, but from
> Adam: But now you can download a-- who uses the track, right? Um, my cost went way up.

> Adam: No, because you have to compare your cost to before there was rail, right? That's the thing. Or before there was AI. Like, the, the cost to across the country has r- changed. This is the before and after.

> Don: No, like the fact that there were like, uh, like dozens and dozens of rail companies, right?
> Adam: Hmm.

> Don: When they were all competing, it was like cheap and easy to get a ticket But after they collapsed, it was like there's one company now.

> Adam: Yeah, I mean, a government-subsidized company that runs at some, like, cost plus measure, right?
> Don: Yeah.
> Adam: It's, like, a good result.

> Don: So is that what you're saying is that eventually all these companies collapse and we get like some kind of, uh, not-for-profit government-sponsored AI model?

> Adam: The AI models exist, right? If all these companies collapse, uh, there's a number of companies that already, you know, run open weight models, um, at, you know, at a very small margin competing with each other Right? Like this technology is not going away.

> Don: Yeah, I don't think that those open models are competing with each other. It's the hardware that's competing. Because you said that the only prohibitive cost to you running your own model is just finding a place to host it,

> Adam: Yeah.
> Don: right? So that's just hardware. So like the hardware game is bigger than just AI.
> Don: Like people use hardware for all sorts of things.

> Adam: I don't understand the point you're arguing with me. Like, I don't-- Like I don't, like I, I don't understand where the disagreement is here.

> Don: Um, I think... So the, the disagreement is you're saying that capitalism is

> Adam: Okay, never mind. You have a negative reaction to capitalism. I, I'm saying competition. The competition between these companies is benefiting us.

> Don: Yeah.
> Adam: Yeah.

> Don: Yeah. But capitalism is not just competition. Capitalism is competition to make money.
> Adam: Well, that's what they're competing to do.

> Don: Yeah, that's what they're competing to do. But like the, um, the reason why we have... Like they're, they're improving the model, but the reason why they're also doing that is because they, they need to keep pushing the envelope to release another release, and they need to keep doing that because there's a host of free options that have been leaked out that are putting pressure on them to do that.

> Don: If that didn't exist and that pressure wasn't there, and they did have a secret sauce, would they bother competing as hard as they are now?

> Adam: I mean, there's still multiple of them. But like, I mean, it doesn't matter. It's a theoretical that's not the case. But

> Don: a, it's a theoretical that highlights the fact that they are-- that it's not the competition. Like it's the competition, but the competition is a direct result, not of this capitalistic idea that we have a secret sauce. The, the competition is a result of, um, pressure because there is a free alternative or a very cheap alternative.

> Adam: the free alternative was released by one of the most aggressive capitalists in the world just as a way to fuck over the companies he didn't like, right?

> Don: Yeah. Well, why he did it is, is

> Adam: This is a common capitalist move called like, uh, it has a literal name, commodify your compliment. But like, I think you're, you're stuck on the word, uh, capitalist, right?

> Adam: I don't w- I don't care, right? I'm just saying competition is benefiting us. Like I don't think we need to be worried that these are going to collapse or the prices are gonna hike. I think that, uh, these models are, are, uh, a fact of nature, I guess, right?

> Don: they're a result of human ingenuity.

> Adam: Yeah. Like they are like the discovery of, um, something, right? Like a-- There's a combination, like, like the building of a, of a, uh, nuclear reactor, right? Like once we've learned how to make them Which took a lot of effort. Now we know how to make them. I mean, maybe nuclear is a bad example because it has, you know, uh, people have concerns about it.

> Adam: But like, um,

> Don: Yeah, no, I, I see what you-- where, where you're going with that is, um, it's a, it's, it's a technology that is not, is like changed how we, how we, you know, conduct business in the technology space. Similar to like other previous things like, you know, um, the internet itself, right?

> Adam: like the internet itself, right? Um, different, different, uh, story behind it. But like for instance, right, the reason we have YouTube, the reason we have Google and all these things, there was like a capitalistic competitive battle around laying fiber like in the 1990s. And like all these companies were competing to lay internet backbone.

> Adam: And like they went bankrupt, and there was all this internet fiber that was never used for like a decade, right? And then companies bought it up, and like the internet benefits from all those companies that, that no longer exist. And people-- Like WorldCom was the big one. Like I don't know when the last time you heard of them was.

> Adam: But we all benefited because people could buy all this internet backbone that was laid at a loss because they went bankrupt. Uh, uh,

> Don: So it's only a benefit when they make mistakes.

> Adam: no. No. I mean, I mean, it was a mistake. But like I think that, uh, something similar is happening, right? Like there's both... There, there was both something very amazing that was going to happen with the internet that was gonna change the world. Like that was very much true. But it was also very much true that those companies like WorldCom that were laying fiber, I mean, they, they didn't benefit from it, right?

> Adam: Like people invested lots of money in them. Uh,

> Don: Yeah. I mean, like, um, like Bell, Bell in Canada laid a lot of fiber, but they still own the network, so they still benefit from it

> Adam: yeah, or like Nortel had to get bailed out or whatever, right? Like these companies, like tons of capital was thrown at them because they're like, "This is gonna be the, the internet's gonna change everything." And they were very right. The internet did change everything, but had fucking nothing to do with Nortel.

> Adam: But the internet benefited from Nortel like putting infrastructure in the ground.
> Don: Yeah. Um, and China stole all of Nortel's

> Adam: There you go.
> Don: And made their, made their own versions of it, right?

> Adam: Okay. We gotta wrap this, though. Okay. So, um, let's go through it again. So what, what were the original q-quotes? Let's see if we've actually made sense of it. We can disagree, um, about things. But so, um, okay. So the first one was... Actually, let's do the second one first. So the first one was, uh, the second one was the Google memo, where Google said we have no moat and neither does OpenAI.

> Adam: So what's your feeling? True, false? What does it mean? Is it true? Is it wrong?

> Don: Oh, the, the memo leaked well, uh, well before the announcement of that new, um, base model, right? So it could have been true at that point, but maybe it's not. Maybe the moat is now in the new, the new base model.

> Adam: See, I feel like it's still true because, like, Brockman may think that they have a moat, but he's saying, "We have a moat that's two years." And like, not very long.

> Don: No, that's not it.

> Adam: Yeah. He's like, "We think we... No, no six months this time. Now we have two years." Like that's, we need to reinvent ourselves in the next two years or...

> Don: Yeah, it seems like the underlying premise of, like, them having something over other companies is temporary. It's still like... So it can't be something that won't eventually be discovered if he's admitting that it's only gonna be two years before somebody else figures it out or...

> Adam: Yeah. So it's like, I mean, I don't want to...
> Don: still, they still don't have one.

> Adam: Yeah, so what do you think? We have no moat and neither does OpenAI. True or false?
> Don: Um, I, I feel like it's false.

> Adam: Oh, I feel like it's true, but yeah, interesting. I mean, I guess it depends on the timeline, but it's like...

> Don: like they have one, but, like, it's, it's a temporary one. And, like, they maybe have one for now, right? Um, but when that one gets bridged, they will be stuck trying to dig out another one.

> Adam: Yeah, they have to find another one.
> Don: And another one to dig out, to dig out
> Adam: Constantly building new moats.

> Don: one 'cause it's constant- new. I, I think that that's it. They do have one, but it's not, it's not permanent.

> Adam: Yeah. Okay, and then the first quote, I think we understand. So he says, "I think of Spud as a new base, a new pre-train, and it's two years' worth of research coming to fruition." Do we...

> Don: So the two years of research doesn't mean that they have two years of before somebody figures it out. Like, you could spend a lot of time on the research and development and then release it and somebody, like, copies it

> Adam: Yeah, like Orion, where they were just like, "It's okay."
> Don: The two years isn't nec- necessarily two years before they figured

> Adam: Is the R1- You're still a small company
> Don: What's the they said, "R1 is on GitHub, Llama is on Hugging Face. What's the 8-54?"

> Don: What's the 850 billion for? So the, the, the, the quote is, "If all this stuff is already built, why are you paying 850 billion?" Like, what are you buying with that?

> Adam: Yeah. I think we actually agree on what the answer is, right? The answer is people are betting on this horse, right? They're saying like, "We know this one moat is only gonna last so long, but we think this company will build the next moat," right?

> Don: They'll keep the treadmill going
> Adam: Let's keep the treadmill going. long enough that we can recoup some of the investment.
> Adam: We've seen this graph, right?

> Adam: We think it, it keeps going up. It's-- We're still, we have different graphs now. We're still at this idea like, oh...

> Don: Betting on them finding a permanent one. They'll be like, "Oh, you'll eventually... Like, you can keep on this treadmill, and then you will find one that they can't bridge."

> Adam: Yeah. So I think we understand it all. I think we, we got through it. What do you think? I should stop sending you decks at 1:00 AM, 10:00 PM.

> Don: I think we figured it out. I mean, it's, it's, it's partial, like, corporate strategy and partial technology, so it's, it kind of sometimes hard to, to, you know, solve those mysteries. We don't know what they're thinking. We don't know what's in their head.

> Adam: Yeah. I don't know this name. I was like, this is the stack trace, 'cause we're like peeling off layers until we figure it out. I don't know. It feels like it makes sense. It's like...

> Don: Like, what were you trying to figure out? Like, what was the, what was the exception that was thrown that you had to dig into the ta- stack trace?

> Adam: So it's that question. What, why?

> Don: Why are s- why are, why are so many investors spending so much money on AI? It's like the question, the core question.

> Adam: Yeah, I mean, the core question is that, is that, that final quote really where it's like, you know, R1 on GitHub.

> Don: Everything's, everything's like on, on open source. Why are we spending money buying $850 billion of something I can fork today?

> Adam: Yeah. But I think the, I think the answer, like...

> Don: But you're not buying that. You're buying this secret thing that we have called... that is making our new-- That's two years of research and development.

> Adam: Th-this group of us,
> Don: Process. You're buying a process.

> Adam: this group of us that we keep on, we pull in a new one out of our hat, right? It's, and like each of these frontier labs has to do it. We didn't talk about Anthropic, but the same thing, right? When they came up with this idea, oh, let's make this Claude code and let's train in a loop to do coding.

> Adam: Like, turns out that was a good idea, right? In the past, whatever, six months, one year, these things have gotten so much better at coding. Yeah.

> Don: Their secret sauce now is like that mythos, right? Where they're like, "Oh, we have this tool that can, like, detect and expose security vulnerabilities in any system. That's our secret sauce."

> Adam: And I think that, yeah, there's a bet That's the thing. There's this bet if you're investing in these companies, you're betting like, yeah, they're gonna keep going. Like it's much easier for a company that's behind to distill from these models or, or learn from their secrets. We're betting that this is the company that's gonna keep going.

> Adam: But like, um, that all assumes also that this goes up forever, right? Like if, if we're playing the game that these are like competing on in terms of what intelligence and reasoning ability, if it just tops out, right?

> Adam: Like if they're like, "We've done everything we can," and the smartest it gets is like, you know, yeah, it's, it's as smart as Adam at like reading something and it's like three times better at coding and like, you know, like it's like, it's kind of like a smart human and it has certain areas that it's really autistic about and it can name like all the trains that were ever shipped in England.

> Adam: That's gonna be a failure, right? Like if, if it's always like that 4.5 where they ship something and it's like, you know, it's, it's a little better, it's not gonna work, right? There's also a bet in that 850 billion that there is more to get. That there, that there's like a smarter or more useful or more practical AI LLM that's just a little bit further and then a little bit further.

> Adam: Because investors aren't very patient, right? If they have another like, "Oh, it's taking us two years to find the next step," maybe the whole thing collapses and people are like, "No, remember, uh, what were those? NFCs or NFPs?

> Don: We have taste

> Adam: NFTs?" Like maybe people jump onto the next one. This, this curve doesn't keep climbing or if the next step is just 100 times larger and you need to be like a, a $800 trillion company, like I don't know.

> Don: Yeah. I think it also has a lot to do with what people are expecting out of the tool and what they're using it for in their day-to-day. 'Cause if it gets to a point where it's good enough,

> Adam: Then you don't notice, right?
> Don: you don't notice and you won't care.

> Adam: If I play against a chess bot and... If I play against a chess bot that's on my phone, like it will beat me, right? If I play against, uh, whatever Alpha Chess, the best chess player in the world, it will also beat me.

> Don: You know, you don't notice.
> Adam: I don't have an ability to differentiate, yeah, these levels, right?
> Don: And why would you pay four times the price for the second one in tokens, right?

> Adam: Yeah. If that's where we hit, right? Like a lot of coding tasks, I mean, we've gone way, way over done.

> Don: I think you'll see something like, um, expert systems, right? Like AI that's used for s- specific applications, and they'll sell it to, like, those people. 'Cause like, you know, um, like s- science and, and research and development and data analysis, like that's a specific kind of thing that they would spend a lot of money on that, on that higher model, right?

> Don: Because they need it. But like your day-to-day Joe Schmo probably won't, and he's okay with like previous versions. So like, we don't always need to have the best.

> Adam: Right? I said, I was telling somebody else, uh, totally different context, but I was saying that a lot of times software development, uh, is more like weightlifting than it is like distance running, right? Like anybody, um, like any runner could run 5K. It's just like some get it done much faster, right? But if you think of weightlifting, you know, if your job is like pick up that thing, um, okay, most of the time at your work you're picking up like a 10-pound thing.

> Adam: Occasionally, you gotta pick up something that's really heavy.
> Don: get an exo suit.

> Adam: Well, maybe. Oh,
> Don: What-- In the analogy would be like an AI tool, right? Like if you're asked to, uh,

> Adam: I see. Yeah, yeah. Yeah,

> Don: you're like, "I can do this," right? But then you're like, "Oh, well, this task, um, I need..." You know, it's like a, a infinitely heavier weight. You're like, "Well, I, like I can't do this in the time that you want," or, "I can't.

> Adam: yeah.
> Don: I need some help."

> Adam: Or even just with people, like before you get in the AI, right? Um, it's like, yeah, your job is mainly picking up 10-pound things, but occasionally you have to pick up a 100-pound one, and some people won't be able to, right? So it's not like a run where if you lack the ability, you'll just be slower at it.

> Adam: Like there'll just be a lot of things you could do and some, some that you can't, right? And so if you have the AI that's at the level of doing 10-pound tasks, whatever, it can do those. But if, if you're at the level where you have the 100-pound task, um, it's a different story.

> Don: Yeah

> Adam: It's like a lot of like software development is just like stupid little things, and then occasionally you get something really hard, right?

> Adam: And it's like some people can't solve the really hard thing, right? And so is there unending appetite for that, or is there a level where it's just like, eh, it's smart enough to throw any, to do any problem we can throw at it? I don't know. I don't know. All right. This has been a... Sorry, man, this went way too long.

> Don: I hope you have, like, some stuff you can use out of it.

> Adam: Yeah, yeah. No, this is awesome. 'Cause I think it's kinda cool 'cause it dates back to this, um, there's like these two guys, right? The

> Don: Yeah.

> Adam: OpenAI. And the, it's interesting 'cause it's not like Sam Altman and Elon Musk and like these capitalists battling it out. It's actually like the engineer and the researcher.

> Adam: The
> Don: Still there.

> Adam: actually doing the work. Yeah. But like so much rests on that, right? Like it doesn't matter what Sam Altman says about how great their new model is, right? It either is or it isn't. And it's either like there is technical ability- He, he's the front man. Like if he's making that quote, it's gonna be half BS, right?

> Adam: Yeah, yeah. Like it's not- But the quote was from Brockman, who's actually leads engineering, right? So I mean, it's also half BS. He was given a statement to the press and probably coached on what he should say. Yeah, yeah, yeah. Like there's, there's no way that they just let him go out off leash- Oh, yeah ... and

> Don: what do you want?
> Adam: right?

> Adam: With that much money on the line, like 800 billion, he's like, "Yeah, this one, this one didn't-" There, there was a guy that he talked to before he went out, and he's like, "Listen, this is what you can say, this is what you can't say." And he's like, "Okay." And then he went out and said, "We got a new model. It's two years of, uh, research and development."

> Adam: And the guy behind the curtain is like, "Thumbs up," right? Let's... But it's cool 'cause all of this stuff, like the finance and the capital and whatever, if the companies are evil or good, it all actually ties back to just, yeah, like the science and the engineering, right? Like the s- the science being like, you know, what's actually possible to learn.

> Adam: Yeah. And the engineering being like, "Can we actually build this?" And like the deep sea people and... Okay, so I have a meeting at 1:00. Do you-- Is there any chance you wanna get lunch or we already spent too much time? Oh, I'll probably have to get back and- Yeah, yeah. No worries ... get the car to pick up, uh, Cato from school.

> Adam: Okay, sorry about that. Yeah, no, we can do it again. I'm up for
> Don: doing a second run

> Adam: or something if we needed it. I think we got lots. I was thinking more like, could we get to do lunch or something we should do? Well, maybe we should do lunch like, uh... Yeah, I could do lunch Friday. Yeah, 'cause I don't have any meetings. Um, but I'd have to... I, uh, I have a meeting till 12:30. Yeah, that's fine. Um, Nikki's gotta bring Arlo to the morning there from 11:00. Oh no. Yeah. He gets this sinus infection like every other month, and he needs to go get antibiotics.

> Adam: But yeah, so after the lunch then. Gonna do one. Let's see. One. There is a, there is a meeting on it. Who knows? Okay. Well, we'll text. We'll text. We'll figure it out. I mean, I could do Thursday as well. Thursday, yeah, I have a, a meeting at, at lunch, so I have to get lunch at. Like 1:00 to 2:00? Yeah. Let's do it. Do one. Yeah. I mean, what do you think about this taco place?

> Adam: I like... Do you wanna just- Oh, yeah ... local lunch? We could just meet there. I've been there, like I went there when it opened. I went for the wing place. Yeah, there's a sign. But it's, I don't think it's open yet. Yeah. Tomorrow one to two, or yeah Yeah, you wanna just meet there? Yeah. Like we live in the same thing.

> Adam: We can just- No, this will be, this will be good. I'm gonna edit it down. I think it's interesting. Yeah. Maybe I should use the word competition instead of capitalism. It always sets people wrong. Uh, well, capitalism is sort of evil. And it's not, like- Your idea of capitalism maybe isn't, but like its result is

> Don: usual.

> Adam: evil because capitalism is usually profit in it. Well, I mean- And when you have stuff that is capitalistic, but also butting up against human interests and like ethics, then you'll have,

> Don: You'll
> Adam: you'll have that
