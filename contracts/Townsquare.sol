// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract Townsquare {
    struct Post {
        uint256 id;
        address author;
        uint64 createdAt;
        bool isPrivate;
        address to;
        int64 score;
        string content;
    }

    struct Comment {
        uint256 id;
        uint256 postId;
        address author;
        uint64 createdAt;
        int64 score;
        string content;
    }

    uint256 public postCount;
    uint256 public commentCount;

    mapping(uint256 => Post) private posts;
    mapping(uint256 => Comment) private comments;
    mapping(uint256 => uint256[]) private postComments;

    mapping(uint256 => mapping(address => int8)) public postVotes;
    mapping(uint256 => mapping(address => int8)) public commentVotes;

    mapping(address => string) public encryptionKeys;

    event PostCreated(
        uint256 indexed postId,
        address indexed author,
        bool isPrivate,
        address indexed to,
        string content
    );
    event CommentCreated(
        uint256 indexed commentId,
        uint256 indexed postId,
        address indexed author,
        string content
    );
    event PostVoted(uint256 indexed postId, address indexed voter, int8 direction, int64 score);
    event CommentVoted(uint256 indexed commentId, address indexed voter, int8 direction, int64 score);
    event EncryptionKeyUpdated(address indexed user, string key);

    function setEncryptionKey(string calldata key) external {
        encryptionKeys[msg.sender] = key;
        emit EncryptionKeyUpdated(msg.sender, key);
    }

    function createPost(string calldata content, bool isPrivate, address to) external returns (uint256) {
        require(bytes(content).length > 0, "Content required");
        if (isPrivate) {
            require(to != address(0), "Recipient required");
            require(bytes(encryptionKeys[msg.sender]).length > 0, "Sender key required");
            require(bytes(encryptionKeys[to]).length > 0, "Recipient key required");
        } else {
            to = address(0);
        }

        postCount += 1;
        uint256 postId = postCount;

        posts[postId] = Post({
            id: postId,
            author: msg.sender,
            createdAt: uint64(block.timestamp),
            isPrivate: isPrivate,
            to: to,
            score: 0,
            content: content
        });

        emit PostCreated(postId, msg.sender, isPrivate, to, content);
        return postId;
    }

    function createComment(uint256 postId, string calldata content) external returns (uint256) {
        require(postId > 0 && postId <= postCount, "Invalid post");
        require(bytes(content).length > 0, "Content required");

        commentCount += 1;
        uint256 commentId = commentCount;
        comments[commentId] = Comment({
            id: commentId,
            postId: postId,
            author: msg.sender,
            createdAt: uint64(block.timestamp),
            score: 0,
            content: content
        });
        postComments[postId].push(commentId);

        emit CommentCreated(commentId, postId, msg.sender, content);
        return commentId;
    }

    function votePost(uint256 postId, int8 direction) external returns (int64) {
        require(postId > 0 && postId <= postCount, "Invalid post");
        require(direction == 1 || direction == -1, "Invalid direction");

        int8 previous = postVotes[postId][msg.sender];
        if (previous == direction) {
            return posts[postId].score;
        }

        int64 delta = int64(direction) - int64(previous);
        posts[postId].score += delta;
        postVotes[postId][msg.sender] = direction;

        emit PostVoted(postId, msg.sender, direction, posts[postId].score);
        return posts[postId].score;
    }

    function voteComment(uint256 commentId, int8 direction) external returns (int64) {
        require(commentId > 0 && commentId <= commentCount, "Invalid comment");
        require(direction == 1 || direction == -1, "Invalid direction");

        int8 previous = commentVotes[commentId][msg.sender];
        if (previous == direction) {
            return comments[commentId].score;
        }

        int64 delta = int64(direction) - int64(previous);
        comments[commentId].score += delta;
        commentVotes[commentId][msg.sender] = direction;

        emit CommentVoted(commentId, msg.sender, direction, comments[commentId].score);
        return comments[commentId].score;
    }

    function getPost(uint256 postId)
        external
        view
        returns (
            uint256 id,
            address author,
            uint64 createdAt,
            bool isPrivate,
            address to,
            int64 score,
            string memory content
        )
    {
        require(postId > 0 && postId <= postCount, "Invalid post");
        Post storage post = posts[postId];
        return (post.id, post.author, post.createdAt, post.isPrivate, post.to, post.score, post.content);
    }

    function getPosts(uint256 offset, uint256 limit)
        external
        view
        returns (
            uint256[] memory ids,
            address[] memory authors,
            uint64[] memory createdAts,
            bool[] memory isPrivates,
            address[] memory tos,
            int64[] memory scores,
            string[] memory contents
        )
    {
        if (offset >= postCount) {
            return (
                new uint256[](0),
                new address[](0),
                new uint64[](0),
                new bool[](0),
                new address[](0),
                new int64[](0),
                new string[](0)
            );
        }

        uint256 end = offset + limit;
        if (end > postCount) {
            end = postCount;
        }
        uint256 size = end - offset;

        ids = new uint256[](size);
        authors = new address[](size);
        createdAts = new uint64[](size);
        isPrivates = new bool[](size);
        tos = new address[](size);
        scores = new int64[](size);
        contents = new string[](size);

        for (uint256 i = 0; i < size; i++) {
            uint256 postId = offset + i + 1;
            Post storage post = posts[postId];
            ids[i] = post.id;
            authors[i] = post.author;
            createdAts[i] = post.createdAt;
            isPrivates[i] = post.isPrivate;
            tos[i] = post.to;
            scores[i] = post.score;
            contents[i] = post.content;
        }
    }

    function getComment(uint256 commentId)
        external
        view
        returns (
            uint256 id,
            uint256 postId,
            address author,
            uint64 createdAt,
            int64 score,
            string memory content
        )
    {
        require(commentId > 0 && commentId <= commentCount, "Invalid comment");
        Comment storage comment = comments[commentId];
        return (
            comment.id,
            comment.postId,
            comment.author,
            comment.createdAt,
            comment.score,
            comment.content
        );
    }

    function getComments(uint256 postId, uint256 offset, uint256 limit)
        external
        view
        returns (
            uint256[] memory ids,
            uint256[] memory postIds,
            address[] memory authors,
            uint64[] memory createdAts,
            int64[] memory scores,
            string[] memory contents
        )
    {
        require(postId > 0 && postId <= postCount, "Invalid post");

        uint256[] storage list = postComments[postId];
        if (offset >= list.length) {
            return (
                new uint256[](0),
                new uint256[](0),
                new address[](0),
                new uint64[](0),
                new int64[](0),
                new string[](0)
            );
        }

        uint256 end = offset + limit;
        if (end > list.length) {
            end = list.length;
        }
        uint256 size = end - offset;

        ids = new uint256[](size);
        postIds = new uint256[](size);
        authors = new address[](size);
        createdAts = new uint64[](size);
        scores = new int64[](size);
        contents = new string[](size);

        for (uint256 i = 0; i < size; i++) {
            uint256 commentId = list[offset + i];
            Comment storage comment = comments[commentId];
            ids[i] = comment.id;
            postIds[i] = comment.postId;
            authors[i] = comment.author;
            createdAts[i] = comment.createdAt;
            scores[i] = comment.score;
            contents[i] = comment.content;
        }
    }
}
